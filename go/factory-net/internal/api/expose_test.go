package api

import (
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// A private Unix-socket server, as a coordinator's sync listener is.
func privateServer(t *testing.T, name string) (string, func()) {
	t.Helper()
	dir, err := os.MkdirTemp("/tmp", "fne-")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { os.RemoveAll(dir) })
	if err := os.Chmod(dir, 0o700); err != nil {
		t.Fatal(err)
	}
	sock := filepath.Join(dir, "http.sock")
	ln, err := net.Listen("unix", sock)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(sock, 0o600); err != nil {
		t.Fatal(err)
	}
	srv := &http.Server{Handler: http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		_, _ = io.WriteString(w, name)
	})}
	go func() { _ = srv.Serve(ln) }()
	stopped := false
	stop := func() {
		if !stopped {
			stopped = true
			_ = srv.Close()
			_ = os.Remove(sock)
		}
	}
	t.Cleanup(stop)
	return "unix:" + sock, stop
}

// P2-R2a H3: a coordinator that crashed left its sync listener exposed, to a socket gone with it.
// Started again, it exposes the same port to its new socket.
func TestExposeTakesOverOnlyAPortWhoseTargetIsGone(t *testing.T) {
	tn := newFake(runningStatus())
	server := New(Config{Tailnet: tn})
	t.Cleanup(func() { server.Close(t.Context()) })
	h := server.Handler()
	expose := func(target string) int {
		t.Helper()
		res := httptest.NewRecorder()
		h.ServeHTTP(res, httptest.NewRequest("POST", "/expose", strings.NewReader(`{"port":8780,"private":true,"target":`+jsonString(target)+`}`)))
		return res.Code
	}
	get := func() string {
		t.Helper()
		res, err := http.Get("http://" + tn.loopbackAddr(":8780") + "/")
		if err != nil {
			t.Fatal(err)
		}
		defer res.Body.Close()
		body, _ := io.ReadAll(res.Body)
		return string(body)
	}
	first, stopFirst := privateServer(t, "first")
	second, _ := privateServer(t, "second")
	if got := expose(first); got != http.StatusCreated {
		t.Fatalf("expose: %d", got)
	}
	listener := tn.loopbackAddr(":8780")
	// A port whose target answers is in use, to the same target or another.
	if got := expose(first); got != http.StatusConflict {
		t.Fatalf("expose again: %d", got)
	}
	if got := expose(second); got != http.StatusConflict {
		t.Fatalf("a live target's port: %d", got)
	}
	if got := get(); got != "first" {
		t.Fatalf("served %q", got)
	}
	// Its server gone, the port goes to the new one, on the same listener.
	stopFirst()
	if got := expose(second); got != http.StatusOK {
		t.Fatalf("take over: %d", got)
	}
	if tn.loopbackAddr(":8780") != listener {
		t.Fatal("the listener was replaced")
	}
	if got := get(); got != "second" {
		t.Fatalf("served %q after the takeover", got)
	}
	exposures := server.Exposures(nil)
	if len(exposures) != 1 || exposures[0].Target != second {
		t.Fatalf("exposures: %+v", exposures)
	}
}
