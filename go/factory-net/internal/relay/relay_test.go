package relay

import (
	"bufio"
	"context"
	"encoding/json"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"strings"
	"sync"
	"testing"
	"time"
)

func upstream(t *testing.T, handler http.HandlerFunc) (*httptest.Server, Upstream) {
	t.Helper()
	s := httptest.NewServer(handler)
	t.Cleanup(s.Close)
	u, err := url.Parse(s.URL)
	if err != nil {
		t.Fatal(err)
	}
	return s, Upstream{Origin: u}
}

func TestGoldenPathsAtBothHops(t *testing.T) {
	data, err := os.ReadFile("testdata/paths.json")
	if err != nil {
		t.Fatal(err)
	}
	var golden struct {
		Cases []struct {
			Method, Path string
			Target       *string
		}
	}
	if err := json.Unmarshal(data, &golden); err != nil {
		t.Fatal(err)
	}
	_, target := upstream(t, func(w http.ResponseWriter, r *http.Request) {
		_, _ = io.WriteString(w, r.RequestURI)
	})
	plane := DataPlane(target, target, Upstream{}, func(*http.Request) context.Context { return context.Background() })
	_, next := upstream(t, plane.ServeHTTP)
	worker := Worker(next)
	for i, row := range golden.Cases {
		for _, h := range []http.Handler{worker, plane} {
			res := httptest.NewRecorder()
			h.ServeHTTP(res, httptest.NewRequest(row.Method, row.Path, nil))
			if row.Target == nil {
				if res.Code != http.StatusNotFound {
					t.Errorf("case %d: got %d, want 404", i, res.Code)
				}
			} else if res.Code != http.StatusOK || res.Body.String() != *row.Target {
				t.Errorf("case %d: got %d %q, want %q", i, res.Code, res.Body.String(), *row.Target)
			}
		}
	}
}

func TestStreamsBeforeUpstreamCompletes(t *testing.T) {
	nextChunk := make(chan struct{})
	_, model := upstream(t, func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer test-token-model" {
			t.Error("model token missing")
		}
		if r.Header.Get("Factory-Net-Remote-Addr") != "" {
			t.Error("forwarded forged identity")
		}
		_, _ = io.WriteString(w, "first\n")
		w.(http.Flusher).Flush()
		select {
		case <-nextChunk:
		case <-r.Context().Done():
			return
		}
		_, _ = io.WriteString(w, "second\n")
	})
	plane := DataPlane(model, model, Upstream{}, func(*http.Request) context.Context { return context.Background() })
	_, next := upstream(t, plane.ServeHTTP)
	worker, _ := upstream(t, Worker(next).ServeHTTP)
	defer close(nextChunk)
	client := &http.Client{Timeout: 3 * time.Second}
	req, err := http.NewRequest("POST", worker.URL+"/model/openai/v1/responses", strings.NewReader("test"))
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set("Authorization", "Bearer test-token-model")
	req.Header.Set("Factory-Net-Remote-Addr", "test-forged-address")
	res, err := client.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer res.Body.Close()
	lines := bufio.NewReader(res.Body)
	if line, err := lines.ReadString('\n'); err != nil || line != "first\n" {
		t.Fatalf("first: %q, %v", line, err)
	}
	nextChunk <- struct{}{}
	if line, err := lines.ReadString('\n'); err != nil || line != "second\n" {
		t.Fatalf("second: %q, %v", line, err)
	}
}

func TestEarlyResponseWhilePostBodyInFlight(t *testing.T) {
	nextChunk := make(chan struct{})
	var release sync.Once
	releaseNext := func() { release.Do(func() { close(nextChunk) }) }
	defer releaseNext()
	_, model := upstream(t, func(w http.ResponseWriter, r *http.Request) {
		_ = http.NewResponseController(w).EnableFullDuplex()
		_, _ = io.WriteString(w, "first\n")
		w.(http.Flusher).Flush()
		select {
		case <-nextChunk:
		case <-r.Context().Done():
			return
		}
		_, _ = io.WriteString(w, "second\n")
	})
	plane := DataPlane(model, model, Upstream{}, func(*http.Request) context.Context { return context.Background() })
	_, next := upstream(t, plane.ServeHTTP)
	worker, _ := upstream(t, Worker(next).ServeHTTP)
	pr, pw := io.Pipe()
	defer pw.Close()
	req, err := http.NewRequest("POST", worker.URL+"/model/openai/v1/responses", pr)
	if err != nil {
		t.Fatal(err)
	}
	req.ContentLength = 4
	req.Header.Set("Authorization", "Bearer test-token-model")
	go func() {
		_, _ = pw.Write([]byte("00"))
	}()
	client := &http.Client{Timeout: 5 * time.Second}
	res, err := client.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer res.Body.Close()
	lines := bufio.NewReader(res.Body)
	if line, err := lines.ReadString('\n'); err != nil || line != "first\n" {
		t.Fatalf("first: %q, %v", line, err)
	}
	if _, err := pw.Write([]byte("00")); err != nil {
		t.Fatalf("finish request body: %v", err)
	}
	if err := pw.Close(); err != nil {
		t.Fatalf("close request body: %v", err)
	}
	releaseNext()
	if line, err := lines.ReadString('\n'); err != nil || line != "second\n" {
		t.Fatalf("second: %q, %v", line, err)
	}
}

func TestLoopbackBind(t *testing.T) {
	listeners, ready, err := Listen(0, "")
	if err != nil {
		t.Fatal(err)
	}
	defer func() {
		for _, ln := range listeners {
			ln.Close()
		}
	}()
	if !strings.HasPrefix(ready.Loopback, "http://127.0.0.1:") {
		t.Fatal("expected a loopback listener")
	}
	docker, err := dockerAddress("")
	if err != nil {
		t.Fatal(err)
	}
	if docker.IsValid() {
		if len(listeners) != 2 || !strings.HasPrefix(ready.Docker, "http://"+docker.String()+":") {
			t.Fatal("expected a second listener on the Docker bridge")
		}
	} else if len(listeners) != 1 {
		t.Fatal("unexpected second listener")
	}
	conn, err := net.DialTimeout("tcp", listeners[0].Addr().String(), time.Second)
	if err != nil {
		t.Fatal(err)
	}
	conn.Close()
	if _, _, err := Listen(0, "lo"); err == nil {
		t.Fatal("accepted a non-Docker interface")
	}
}
