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

func TestTailnetDenialDoesNotReadBody(t *testing.T) {
	tn := newFake(runningStatus())
	tn.whois["100.64.0.1"] = whoisAlice()
	tn.whois["100.64.0.3"] = whoisWorker2()
	s := New(Config{Tailnet: tn, GitDataPort: 1})
	t.Cleanup(func() { s.Close(t.Context()) })
	be := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		t.Error("denied request reached the backend")
		_, _ = io.Copy(io.Discard, r.Body)
	}))
	t.Cleanup(be.Close)
	callAPI(t, s.Handler(), "POST", "/expose", `{"port":80,"target":`+jsonString(be.URL)+`}`, 201)
	callAPI(t, s.Handler(), "POST", "/data-plane", `{"port":81,"modelTarget":`+jsonString(be.URL)+`}`, 201)
	for _, tc := range []struct {
		name, addr, path string
		handler          http.Handler
		want             int
	}{
		{"unknown exposure peer", "100.64.0.99:10", "/", s.exposed[80].srv.Handler, 401},
		{"unknown data-plane peer", "100.64.0.99:10", "/model/openai/v1/responses", s.dataPlane.srv.Handler, 403},
		{"wrong data-plane role", "100.64.0.1:10", "/model/openai/v1/responses", s.dataPlane.srv.Handler, 403},
		{"worker without lease", "100.64.0.3:10", "/model/openai/v1/responses", s.dataPlane.srv.Handler, 403},
	} {
		t.Run(tc.name, func(t *testing.T) {
			body := &unreadTailnetBody{}
			req := httptest.NewRequest("POST", tc.path, body)
			req.RemoteAddr = tc.addr
			req.Header.Set(HeaderRemoteAddr, "100.64.0.3:10")
			req.Header.Set("Authorization", "Bearer test-token-model")
			res := httptest.NewRecorder()
			tc.handler.ServeHTTP(res, req)
			if res.Code != tc.want || body.reads != 0 || res.Header().Get("Connection") != "close" {
				t.Fatalf("status %d, body reads %d, connection %q; want status %d, zero reads and close",
					res.Code, body.reads, res.Header().Get("Connection"), tc.want)
			}
		})
	}
}

type unreadTailnetBody struct{ reads int }

func (b *unreadTailnetBody) Read([]byte) (int, error) {
	b.reads++
	return 0, io.ErrUnexpectedEOF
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

// P2-R2a H3: a coordinator restarted while factory-net kept running asks for the data plane
// again. It keeps the port and every grant, and serves the model target the new start names.
func TestDataPlaneStartedAgainKeepsItsPortAndGrants(t *testing.T) {
	upstream := func(name string) *httptest.Server {
		s := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			_, _ = io.WriteString(w, name+" "+r.URL.Path)
		}))
		t.Cleanup(s.Close)
		return s
	}
	before, after := upstream("before"), upstream("after")
	tn := newFake(runningStatus())
	const cap = "agentrail.dev/cap/factory"
	tn.whois["127.0.0.1"] = &apitype.WhoIsResponse{Node: &tailcfg.Node{StableID: "worker"}, CapMap: tailcfg.PeerCapMap{cap: {`{"role":"worker"}`}}}
	server := New(Config{Tailnet: tn, GitDataPort: 1})
	t.Cleanup(func() { server.Close(t.Context()) })
	h := server.Handler()
	start := func(port int, target, owner string) int {
		t.Helper()
		res := httptest.NewRecorder()
		h.ServeHTTP(res, httptest.NewRequest("POST", "/data-plane", strings.NewReader(`{"port":`+strconv.Itoa(port)+`,"modelTarget":`+jsonString(target)+`,"owner":`+jsonString(owner)+`}`)))
		return res.Code
	}
	ask := func(port string) (int, string) {
		t.Helper()
		addr := tn.loopbackAddr(port)
		if addr == "" {
			return 0, ""
		}
		req, _ := http.NewRequest("POST", "http://"+addr+"/model/anthropic/v1/messages", strings.NewReader("{}"))
		req.Header.Set("X-Api-Key", "test-token-model")
		res, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		defer res.Body.Close()
		body, _ := io.ReadAll(res.Body)
		return res.StatusCode, string(body)
	}
	if got := start(8765, before.URL, "store-one"); got != http.StatusCreated {
		t.Fatalf("first start: %d", got)
	}
	expires := time.Now().Add(time.Minute).UnixMilli()
	body, _ := json.Marshal(dataGrantRequest{ID: "dp:lease-1", PeerID: "worker", ModelToken: "test-token-model", ExpiresAt: expires, MaxExpiresAt: expires + 60_000})
	install := httptest.NewRecorder()
	h.ServeHTTP(install, httptest.NewRequest("POST", "/data-plane/grants", strings.NewReader(string(body))))
	if install.Code != http.StatusNoContent {
		t.Fatalf("install: %d %s", install.Code, install.Body)
	}
	listener := tn.loopbackAddr(":8765")
	if code, got := ask(":8765"); code != 200 || !strings.HasPrefix(got, "before ") {
		t.Fatalf("before the restart: %d %q", code, got)
	}

	for _, port := range []int{8765, 8766} {
		if got := start(port, after.URL, "store-two"); got != http.StatusConflict {
			t.Fatalf("another store starting on %d got %d", port, got)
		}
	}
	busy, err := tn.Listen(":8766")
	if err != nil {
		t.Fatal(err)
	}
	defer busy.Close()
	if got := start(8766, after.URL, "store-one"); got != http.StatusConflict {
		t.Fatalf("move to occupied port: %d", got)
	}
	if code, got := ask(":8765"); code != 200 || !strings.HasPrefix(got, "before ") {
		t.Fatalf("after refused starts: %d %q", code, got)
	}
	_ = busy.Close()

	// The coordinator comes back with its model proxy elsewhere: same port, same listener.
	if got := start(8765, after.URL, "store-one"); got != http.StatusOK {
		t.Fatalf("start again: %d", got)
	}
	if tn.loopbackAddr(":8765") != listener {
		t.Fatal("the data plane's listener was replaced")
	}
	if code, got := ask(":8765"); code != 200 || got != "after /anthropic/v1/messages" {
		t.Fatalf("after the restart: %d %q", code, got)
	}
	// The grant kept its deadline and cap: renewed within them, never past the cap.
	renew := func(at int64) int {
		res := httptest.NewRecorder()
		h.ServeHTTP(res, httptest.NewRequest("PUT", "/data-plane/grants/dp:lease-1", strings.NewReader(`{"expiresAt":`+strconv.FormatInt(at, 10)+`}`)))
		return res.Code
	}
	if got := renew(expires + 30_000); got != http.StatusNoContent {
		t.Fatalf("renew: %d", got)
	}
	if got := renew(expires + 120_000); got != http.StatusBadRequest {
		t.Fatalf("renew past the cap: %d", got)
	}

	// Started on another port: the new one opens first, the old one closes, the grant stays.
	if got := start(8766, after.URL, "store-one"); got != http.StatusOK {
		t.Fatalf("move: %d", got)
	}
	if tn.loopbackAddr(":8765") != "" {
		t.Error("the old port is still open")
	}
	if code, got := ask(":8766"); code != 200 || got != "after /anthropic/v1/messages" {
		t.Fatalf("after the move: %d %q", code, got)
	}
	// A stop still ends it, grants and all.
	stop := httptest.NewRecorder()
	h.ServeHTTP(stop, httptest.NewRequest("DELETE", "/data-plane", nil))
	if stop.Code != http.StatusNoContent || tn.loopbackAddr(":8766") != "" {
		t.Fatalf("stop: %d", stop.Code)
	}
	if got := renew(expires + 30_000); got != http.StatusNotFound {
		t.Fatalf("renew after stop: %d", got)
	}
}
