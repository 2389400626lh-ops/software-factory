package api

import (
	"bytes"
	"context"
	"encoding/json"
	"flag"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

var update = flag.Bool("update", false, "rewrite golden files in testdata/")

var testBuild = BuildInfo{Version: "test", TailscaleVersion: "v1.104.7"}

func newTestServer(t *testing.T, f *fakeTailnet) (*Server, *httptest.Server) {
	t.Helper()
	s := New(Config{Tailnet: f, ControlURL: "http://127.0.0.1:58080", Build: testBuild, DialTimeout: 200 * time.Millisecond})
	hs := httptest.NewServer(s.Handler())
	t.Cleanup(func() {
		hs.Close()
		s.Close(context.Background())
	})
	return s, hs
}

func do(t *testing.T, method, url string, body string, hdr ...string) (int, []byte, http.Header) {
	t.Helper()
	var r io.Reader
	if body != "" {
		r = strings.NewReader(body)
	}
	req, err := http.NewRequest(method, url, r)
	if err != nil {
		t.Fatal(err)
	}
	for i := 0; i+1 < len(hdr); i += 2 {
		req.Header.Set(hdr[i], hdr[i+1])
	}
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer res.Body.Close()
	b, _ := io.ReadAll(res.Body)
	return res.StatusCode, b, res.Header
}

// golden compares got with testdata/name. These files double as the wire
// contract fixtures that packages/net's tests parse.
func golden(t *testing.T, name string, got []byte) {
	t.Helper()
	path := filepath.Join("testdata", name)
	if *update {
		if err := os.WriteFile(path, got, 0o644); err != nil {
			t.Fatal(err)
		}
		return
	}
	want, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("%v (run go test ./... -update to create it)", err)
	}
	if !bytes.Equal(got, want) {
		t.Errorf("%s differs from golden file (run with -update if intended)\n--- got\n%s\n--- want\n%s", name, got, want)
	}
}

func errCode(t *testing.T, b []byte) string {
	t.Helper()
	var e ErrorBody
	if err := json.Unmarshal(b, &e); err != nil {
		t.Fatalf("not an error body: %s", b)
	}
	if e.Error.Message == "" {
		t.Errorf("error without message: %s", b)
	}
	return e.Error.Code
}

func TestStatusRunning(t *testing.T) {
	_, hs := newTestServer(t, newFake(runningStatus()))
	code, b, h := do(t, "GET", hs.URL+"/status", "")
	if code != 200 || h.Get("Content-Type") != "application/json" {
		t.Fatalf("got %d %s", code, b)
	}
	golden(t, "status-running.json", b)

	var st Status
	if err := json.Unmarshal(b, &st); err != nil {
		t.Fatal(err)
	}
	if st.Self == nil || st.Self.DNSName != "worker-1.factory.internal" || st.Self.User != "" {
		t.Errorf("self: %+v", st.Self)
	}
	if len(st.Peers) != 2 || st.Peers[0].HostName != "alice-laptop" || st.Peers[1].HostName != "worker-2" {
		t.Fatalf("peers not sorted by name: %+v", st.Peers)
	}
	if st.Peers[0].User != "alice" || st.Peers[0].Connection != "relay" {
		t.Errorf("alice: %+v", st.Peers[0])
	}
	if st.Peers[1].User != "" || st.Peers[1].Connection != "direct" || st.Peers[1].Tags[0] != "tag:worker" {
		t.Errorf("worker-2 should be tagged, userless and direct: %+v", st.Peers[1])
	}
}

func TestStatusNeedsLogin(t *testing.T) {
	_, hs := newTestServer(t, newFake(needsLoginStatus()))
	code, b, _ := do(t, "GET", hs.URL+"/status", "")
	if code != 200 {
		t.Fatalf("got %d %s", code, b)
	}
	golden(t, "status-needs-login.json", b)
	var raw map[string]any
	_ = json.Unmarshal(b, &raw)
	if _, ok := raw["self"]; ok {
		t.Error("self should be omitted until the node is Running")
	}
	for _, k := range []string{"peers", "certDomains", "health", "exposed"} {
		if _, ok := raw[k].([]any); !ok {
			t.Errorf("%s should be an array, never null: %s", k, b)
		}
	}
}

func TestWhoIsUser(t *testing.T) {
	f := newFake(runningStatus())
	f.whois["100.64.0.1"] = whoisAlice()
	_, hs := newTestServer(t, f)
	code, b, _ := do(t, "GET", hs.URL+"/whois?addr=100.64.0.1:51234", "")
	if code != 200 {
		t.Fatalf("got %d %s", code, b)
	}
	golden(t, "whois-user.json", b)
	var w WhoIs
	_ = json.Unmarshal(b, &w)
	if w.Kind != KindUser || w.User == nil || w.User.LoginName != "alice" || len(w.Tags) != 0 {
		t.Errorf("got %+v", w)
	}
	var compact bytes.Buffer
	_ = json.Compact(&compact, w.CapMap["agentrail.dev/cap/factory"][0])
	if compact.String() != `{"role":"operator"}` {
		t.Errorf("capMap: %v", w.CapMap)
	}
}

func TestWhoIsTagged(t *testing.T) {
	f := newFake(runningStatus())
	f.whois["100.64.0.3"] = whoisWorker2()
	_, hs := newTestServer(t, f)
	code, b, _ := do(t, "GET", hs.URL+"/whois?addr=100.64.0.3", "")
	if code != 200 {
		t.Fatalf("got %d %s", code, b)
	}
	golden(t, "whois-tagged.json", b)
	var w WhoIs
	_ = json.Unmarshal(b, &w)
	if w.Kind != KindTagged || w.User != nil || w.Tags[0] != "tag:worker" || w.Node.HostName != "worker-2" {
		t.Errorf("a tagged node must carry no user identity: %+v", w)
	}
	if !bytes.Contains(b, []byte(`"user": null`)) {
		t.Errorf("user should be an explicit null: %s", b)
	}
}

func TestWhoIsErrors(t *testing.T) {
	f := newFake(runningStatus())
	_, hs := newTestServer(t, f)
	for _, tc := range []struct {
		query string
		code  int
		err   string
	}{
		{"", 400, CodeBadRequest},
		{"?addr=", 400, CodeBadRequest},
		{"?addr=worker-2", 400, CodeBadRequest},
		{"?addr=100.64.0.9:80:1", 400, CodeBadRequest},
		{"?addr=100.64.0.9:4242", 404, CodeNotFound},
		{"?addr=%5Bfd7a:115c:a1e0::9%5D:4242", 404, CodeNotFound},
	} {
		code, b, _ := do(t, "GET", hs.URL+"/whois"+tc.query, "")
		if code != tc.code || errCode(t, b) != tc.err {
			t.Errorf("%q: got %d %s", tc.query, code, b)
		}
		if tc.query == "?addr=100.64.0.9:4242" {
			golden(t, "error-not-found.json", b)
		}
	}

	f.st = needsLoginStatus()
	code, b, _ := do(t, "GET", hs.URL+"/whois?addr=100.64.0.1", "")
	if code != 503 || errCode(t, b) != CodeNotRunning {
		t.Errorf("not running: got %d %s", code, b)
	}
}

func TestUnknownRoute(t *testing.T) {
	_, hs := newTestServer(t, newFake(runningStatus()))
	code, b, _ := do(t, "GET", hs.URL+"/nope", "")
	if code != 404 || errCode(t, b) != CodeNotFound {
		t.Errorf("got %d %s", code, b)
	}
	code, b, _ = do(t, "POST", hs.URL+"/status", "")
	if code != 405 || errCode(t, b) != CodeMethodNotAllowed {
		t.Errorf("POST /status: got %d %s", code, b)
	}
}

// backend is a local server standing in for the TypeScript side.
func backend(t *testing.T) (*httptest.Server, chan *http.Request) {
	t.Helper()
	seen := make(chan *http.Request, 10)
	hs := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		seen <- r.Clone(context.Background())
		w.Header().Set("Content-Type", "text/plain")
		_, _ = io.WriteString(w, "hello from "+r.URL.Path)
	}))
	t.Cleanup(hs.Close)
	return hs, seen
}

func TestExposeForwardsWithCallerAddress(t *testing.T) {
	f := newFake(runningStatus())
	f.whois["127.0.0.1"] = whoisAlice()
	_, hs := newTestServer(t, f)
	be, seen := backend(t)

	code, b, _ := do(t, "POST", hs.URL+"/expose", `{"port":80,"target":"`+be.URL+`"}`)
	if code != 201 {
		t.Fatalf("expose: %d %s", code, b)
	}
	golden(t, "expose.json", []byte(strings.ReplaceAll(string(b), be.URL, "http://127.0.0.1:58010")))
	var e Exposure
	_ = json.Unmarshal(b, &e)
	if e.URL != "http://worker-1.factory.internal" || e.TLS != TLSNone {
		t.Errorf("exposure: %+v", e)
	}

	// A peer calls the tailnet port and tries to spoof our headers.
	tailnetAddr := f.loopbackAddr(":80")
	req, _ := http.NewRequest("GET", "http://"+tailnetAddr+"/whoami?x=1", nil)
	req.Host = "worker-1.factory.internal"
	req.Header.Set("Factory-Net-Remote-Addr", "100.64.0.99:1")
	req.Header.Set("factory-net-anything", "spoofed")
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	body, _ := io.ReadAll(res.Body)
	res.Body.Close()
	if res.StatusCode != 200 || string(body) != "hello from /whoami" {
		t.Fatalf("forwarded: %d %s", res.StatusCode, body)
	}
	r := <-seen
	got := r.Header.Values(HeaderRemoteAddr)
	if len(got) != 1 {
		t.Fatalf("want exactly one %s, got %v", HeaderRemoteAddr, got)
	}
	if host, _, _ := net.SplitHostPort(got[0]); host != "127.0.0.1" {
		t.Errorf("%s = %q, want the connection's real address", HeaderRemoteAddr, got[0])
	}
	if r.Header.Get("Factory-Net-Anything") != "" {
		t.Error("spoofed Factory-Net-* header was forwarded")
	}
	if r.Host != "worker-1.factory.internal" || r.URL.RawQuery != "x=1" {
		t.Errorf("host %q query %q", r.Host, r.URL.RawQuery)
	}
	if r.Header.Get("X-Forwarded-For") != "127.0.0.1" {
		t.Errorf("X-Forwarded-For = %q", r.Header.Get("X-Forwarded-For"))
	}

	// Listing, conflict, removal.
	code, b, _ = do(t, "GET", hs.URL+"/expose", "")
	if code != 200 || !strings.Contains(string(b), `"port": 80`) {
		t.Errorf("list: %d %s", code, b)
	}
	code, b, _ = do(t, "POST", hs.URL+"/expose", `{"port":80,"target":"`+be.URL+`"}`)
	if code != 409 || errCode(t, b) != CodeConflict {
		t.Errorf("duplicate: %d %s", code, b)
	}
	code, _, _ = do(t, "DELETE", hs.URL+"/expose/80", "")
	if code != 204 {
		t.Errorf("delete: %d", code)
	}
	if err := eventually(func() bool { return f.loopbackAddr(":80") == "" }); err != nil {
		t.Error("tailnet listener not closed")
	}
	code, b, _ = do(t, "DELETE", hs.URL+"/expose/80", "")
	if code != 404 || errCode(t, b) != CodeNotFound {
		t.Errorf("second delete: %d %s", code, b)
	}
}

func TestExposeUnixTargetAndDeadBackend(t *testing.T) {
	f := newFake(runningStatus())
	f.whois["127.0.0.1"] = whoisAlice()
	_, hs := newTestServer(t, f)

	dir, err := os.MkdirTemp("", "fn")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { os.RemoveAll(dir) })
	sock := filepath.Join(dir, "be.sock")
	ln, err := net.Listen("unix", sock)
	if err != nil {
		t.Fatal(err)
	}
	be := &http.Server{Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = io.WriteString(w, "unix:"+r.Header.Get(HeaderRemoteAddr))
	})}
	go be.Serve(ln)
	t.Cleanup(func() { be.Close() })

	code, b, _ := do(t, "POST", hs.URL+"/expose", `{"port":8080,"target":"unix:`+sock+`"}`)
	if code != 201 || !strings.Contains(string(b), "worker-1.factory.internal:8080") {
		t.Fatalf("expose: %d %s", code, b)
	}
	code, b, _ = do(t, "GET", "http://"+f.loopbackAddr(":8080")+"/", "")
	if code != 200 || !strings.HasPrefix(string(b), "unix:127.0.0.1:") {
		t.Errorf("forwarded: %d %s", code, b)
	}

	// A target nobody listens on gives a JSON 502, not a hang.
	code, b, _ = do(t, "POST", hs.URL+"/expose", `{"port":81,"target":"http://127.0.0.1:1"}`)
	if code != 201 {
		t.Fatalf("expose: %d %s", code, b)
	}
	code, b, _ = do(t, "GET", "http://"+f.loopbackAddr(":81")+"/", "")
	if code != 502 || errCode(t, b) != CodeUnavailable {
		t.Errorf("dead backend: %d %s", code, b)
	}
}

func TestExposeValidation(t *testing.T) {
	f := newFake(runningStatus())
	_, hs := newTestServer(t, f)
	for _, body := range []string{
		`not json`,
		`{"port":80,"target":"http://127.0.0.1:1","extra":true}`,
		`{"port":0,"target":"http://127.0.0.1:1"}`,
		`{"port":70000,"target":"http://127.0.0.1:1"}`,
		`{"port":80,"target":"http://example.com:80"}`,
		`{"port":80,"target":"http://10.0.0.5:80"}`,
		`{"port":80,"target":"https://127.0.0.1:443"}`,
		`{"port":80,"target":"http://127.0.0.1:1/path"}`,
		`{"port":80,"target":"http://user:pw@127.0.0.1:1"}`,
		`{"port":80,"target":"unix:relative.sock"}`,
		`{"port":80,"target":""}`,
		`{"port":80,"target":"http://127.0.0.1:1","tls":"self-signed"}`,
	} {
		code, b, _ := do(t, "POST", hs.URL+"/expose", body)
		if code != 400 || errCode(t, b) != CodeBadRequest {
			t.Errorf("%s: got %d %s", body, code, b)
		}
	}
	for _, ok := range []string{"http://127.0.0.1:58010", "http://[::1]:58010", "http://localhost:58010/", "unix:/tmp/x.sock"} {
		if _, err := parseTarget(ok); err != nil {
			t.Errorf("%s: %v", ok, err)
		}
	}
}

func TestExposeTailnetCertNeedsControlSupport(t *testing.T) {
	f := newFake(runningStatus())
	f.st.CertDomains = []string{tlsHost}
	f.certPair = func(context.Context, string) ([]byte, []byte, error) {
		return nil, nil, io.ErrUnexpectedEOF
	}
	_, hs := newTestServer(t, f)
	code, b, _ := do(t, "POST", hs.URL+"/expose", `{"port":443,"target":"http://127.0.0.1:1","tls":"tailnet-cert"}`)
	if code != 409 || errCode(t, b) != CodeConflict || !strings.Contains(string(b), "unexpected EOF") {
		t.Errorf("got %d %s", code, b)
	}
	f.st = needsLoginStatus()
	code, b, _ = do(t, "POST", hs.URL+"/expose", `{"port":443,"target":"http://127.0.0.1:1","tls":"tailnet-cert"}`)
	if code != 503 || errCode(t, b) != CodeNotRunning {
		t.Errorf("not running: got %d %s", code, b)
	}
}

func TestExposureURL(t *testing.T) {
	for _, tc := range []struct {
		e    Exposure
		want string
	}{
		{Exposure{Port: 80, TLS: TLSNone}, "http://w.ts.net"},
		{Exposure{Port: 8080, TLS: TLSNone}, "http://w.ts.net:8080"},
		{Exposure{Port: 443, TLS: TLSTailnetCert}, "https://w.ts.net"},
		{Exposure{Port: 443, TLS: TLSNone}, "http://w.ts.net:443"},
	} {
		if got := exposureURL("w.ts.net", tc.e); got != tc.want {
			t.Errorf("%+v: got %s want %s", tc.e, got, tc.want)
		}
	}
}

func TestProxy(t *testing.T) {
	f := newFake(runningStatus())
	_, hs := newTestServer(t, f)
	seen := make(chan *http.Request, 10)
	peer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		seen <- r.Clone(context.Background())
		w.Header().Set(HeaderError, "forged")
		w.WriteHeader(201)
		_, _ = io.WriteString(w, r.Method+" "+r.URL.RequestURI())
	}))
	t.Cleanup(peer.Close)
	f.routes["100.64.0.3:80"] = peer.Listener.Addr().String()

	for _, host := range []string{"worker-2", "worker-2.factory.internal", "WORKER-2.factory.internal.", "100.64.0.3"} {
		code, b, h := do(t, "POST", hs.URL+"/proxy/http/"+host+"/a/b?q=1", "payload", "Factory-Net-Remote-Addr", "spoof")
		if code != 201 || string(b) != "POST /a/b?q=1" {
			t.Errorf("%s: got %d %s", host, code, b)
			continue
		}
		if h.Get(HeaderError) != "" {
			t.Errorf("%s: the peer forged %s", host, HeaderError)
		}
		r := <-seen
		if r.Header.Get(HeaderRemoteAddr) != "" {
			t.Errorf("%s: Factory-Net-* header leaked to the peer", host)
		}
		wantHost := "worker-2.factory.internal:80"
		if host == "100.64.0.3" {
			wantHost = "100.64.0.3:80"
		}
		if r.Host != wantHost {
			t.Errorf("%s: Host = %q, want %q", host, r.Host, wantHost)
		}
	}
	// Explicit port; root path.
	f.routes["100.64.0.3:8080"] = peer.Listener.Addr().String()
	if code, b, _ := do(t, "GET", hs.URL+"/proxy/http/worker-2:8080/", ""); code != 201 || string(b) != "GET /" {
		t.Errorf("port 8080: %d %s", code, b)
	}

	for _, tc := range []struct {
		path string
		code int
		err  string
	}{
		{"/proxy/ftp/worker-2/", 400, CodeBadRequest},
		{"/proxy/http/worker-2:99999/", 400, CodeBadRequest},
		{"/proxy/http/1.1.1.1/", 403, CodeForbidden},
		{"/proxy/http/192.168.1.1:22/", 403, CodeForbidden},
		{"/proxy/http/example.com/", 404, CodeNotFound},
		{"/proxy/http/alice-laptop/", 502, CodeDialFailed}, // policy drops the SYN
	} {
		code, b, h := do(t, "GET", hs.URL+tc.path, "")
		if code != tc.code || errCode(t, b) != tc.err || h.Get(HeaderError) != tc.err {
			t.Errorf("%s: got %d %s (%s=%q)", tc.path, code, b, HeaderError, h.Get(HeaderError))
		}
	}
	for _, d := range f.dialed {
		if !strings.HasPrefix(d, "100.64.0.") {
			t.Errorf("dialed a non-tailnet address: %s", d)
		}
	}

	f.st = needsLoginStatus()
	if code, b, _ := do(t, "GET", hs.URL+"/proxy/http/worker-2/", ""); code != 503 || errCode(t, b) != CodeNotRunning {
		t.Errorf("not running: %d %s", code, b)
	}
}
