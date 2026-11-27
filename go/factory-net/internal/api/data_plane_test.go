package api

import (
	"encoding/json"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"

	"tailscale.com/client/tailscale/apitype"
	"tailscale.com/tailcfg"
)

func TestDataPlaneRequiresWhoIsGrant(t *testing.T) {
	git := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = io.WriteString(w, r.URL.Path)
	}))
	defer git.Close()
	_, port, err := net.SplitHostPort(strings.TrimPrefix(git.URL, "http://"))
	if err != nil {
		t.Fatal(err)
	}
	p, err := strconv.Atoi(port)
	if err != nil {
		t.Fatal(err)
	}

	for _, tc := range []struct {
		name   string
		grant  string
		status int
	}{
		{"unknown", "", 403},
		{"replica", `{"role":"replica"}`, 403},
		{"worker", `{"role":"worker"}`, 200},
	} {
		t.Run(tc.name, func(t *testing.T) {
			tn := newFake(runningStatus())
			const cap = "agentrail.dev/cap/factory"
			// This grant must come from the connection, regardless of the header.
			tn.whois["100.64.0.1"] = &apitype.WhoIsResponse{Node: &tailcfg.Node{StableID: "forged"}, CapMap: tailcfg.PeerCapMap{cap: {`{"role":"worker"}`}}}
			if tc.grant != "" {
				tn.whois["127.0.0.1"] = &apitype.WhoIsResponse{Node: &tailcfg.Node{StableID: "real"}, CapMap: tailcfg.PeerCapMap{cap: {tailcfg.RawMessage(tc.grant)}}}
			}
			server := New(Config{Tailnet: tn, GitDataPort: p})
			t.Cleanup(func() { server.Close(t.Context()) })
			h := server.Handler()

			setup := httptest.NewRecorder()
			h.ServeHTTP(setup, httptest.NewRequest("POST", "/data-plane", strings.NewReader(`{"port":8765,"modelTarget":`+jsonString(git.URL)+`}`)))
			if setup.Code != 201 {
				t.Fatalf("setup got %d: %s", setup.Code, setup.Body)
			}
			grant := httptest.NewRecorder()
			reqBody, err := json.Marshal(dataGrantRequest{ID: "test-lease", PeerID: "real", GitSessionID: "gs:run.1", ExpiresAt: time.Now().Add(time.Minute).UnixMilli()})
			if err != nil {
				t.Fatal(err)
			}
			h.ServeHTTP(grant, httptest.NewRequest("POST", "/data-plane/grants", strings.NewReader(string(reqBody))))
			if grant.Code != http.StatusNoContent {
				t.Fatalf("install grant: %d %s", grant.Code, grant.Body)
			}
			addr := tn.loopbackAddr(":8765")
			req, err := http.NewRequest("POST", "http://"+addr+"/git/gs:run.1/test-secret/git-upload-pack", nil)
			if err != nil {
				t.Fatal(err)
			}
			req.Header.Set(HeaderRemoteAddr, "100.64.0.1:80")
			result, err := http.DefaultClient.Do(req)
			if err != nil {
				t.Fatal(err)
			}
			defer result.Body.Close()
			if result.StatusCode != tc.status {
				t.Errorf("got %d want %d", result.StatusCode, tc.status)
			}
			result.Body.Close()
			res, err := http.Get("http://" + addr + "/git/sessions")
			if err != nil {
				t.Fatal(err)
			}
			res.Body.Close()
			if res.StatusCode != 404 {
				t.Errorf("management route got %d", res.StatusCode)
			}

			h.ServeHTTP(httptest.NewRecorder(), httptest.NewRequest("DELETE", "/data-plane", nil))
			if tn.loopbackAddr(":8765") != "" {
				t.Error("listener still open")
			}
		})
	}
}

func jsonString(s string) string {
	b, _ := json.Marshal(s)
	return string(b)
}

func TestPrivateExposureRejectsTCPAndPublicSockets(t *testing.T) {
	server := New(Config{Tailnet: newFake(runningStatus())})
	t.Cleanup(func() { server.Close(t.Context()) })
	h := server.Handler()
	check := func(target string, want int) {
		t.Helper()
		res := httptest.NewRecorder()
		h.ServeHTTP(res, httptest.NewRequest("POST", "/expose", strings.NewReader(`{"port":8765,"private":true,"target":`+jsonString(target)+`}`)))
		if res.Code != want {
			t.Fatalf("got %d want %d: %s", res.Code, want, res.Body.String())
		}
	}
	check("http://127.0.0.1:8080", 400)
	dir, err := os.MkdirTemp("/tmp", "fnp-")
	if err != nil {
		t.Fatal(err)
	}
	defer os.RemoveAll(dir)
	sock := filepath.Join(dir, "private.sock")
	ln, err := net.Listen("unix", sock)
	if err != nil {
		t.Fatal(err)
	}
	defer ln.Close()
	if err := os.Chmod(sock, 0666); err != nil {
		t.Fatal(err)
	}
	check("unix:"+sock, 400)
	if err := os.Chmod(sock, 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(dir, 0755); err != nil {
		t.Fatal(err)
	}
	check("unix:"+sock, 400)
	if err := os.Chmod(dir, 0700); err != nil {
		t.Fatal(err)
	}
	check("unix:"+sock, 201)
}
