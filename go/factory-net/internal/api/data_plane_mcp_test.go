package api

import (
	"encoding/json"
	"encoding/pem"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strconv"
	"strings"
	"testing"
	"time"

	"tailscale.com/client/tailscale/apitype"
	"tailscale.com/tailcfg"
)

// The MCP lane (P2-F48): a lease grant names its MCP run token, and the data plane forwards /mcp
// to the gateway's TLS front only with exactly that bearer, from that worker, while it lives.
func TestDataPlaneForwardsMCPUnderTheGrantThatNamesItsToken(t *testing.T) {
	var seen []string
	front := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		seen = append(seen, r.Method+" "+r.URL.Path+" "+r.Header.Get("Authorization"))
		_, _ = io.WriteString(w, `{"jsonrpc":"2.0","id":1,"result":{}}`)
	}))
	defer front.Close()
	frontURL, err := url.Parse(front.URL)
	if err != nil {
		t.Fatal(err)
	}
	frontPort, _ := strconv.Atoi(frontURL.Port())
	caPem := string(pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: front.Certificate().Raw}))

	tn := newFake(runningStatus())
	for ip, id := range map[string]tailcfg.StableNodeID{"127.0.0.1": "worker-a"} {
		tn.whois[ip] = &apitype.WhoIsResponse{
			Node: &tailcfg.Node{StableID: id}, CapMap: tailcfg.PeerCapMap{factoryCapability: {`{"role":"worker"}`}},
		}
	}
	s := New(Config{Tailnet: tn, GitDataPort: 1})
	t.Cleanup(func() { s.Close(t.Context()) })
	h := s.Handler()
	call := func(method, path, body string, want int) {
		t.Helper()
		res := httptest.NewRecorder()
		h.ServeHTTP(res, httptest.NewRequest(method, path, strings.NewReader(body)))
		if res.Code != want {
			t.Fatalf("%s %s: got %d, want %d: %s", method, path, res.Code, want, res.Body.String())
		}
	}
	target := func(port int, name, ca string) string {
		b, _ := json.Marshal(map[string]any{"port": 8770, "modelTarget": "http://127.0.0.1:1", "mcp": map[string]any{"port": port, "serverName": name, "caPem": ca}})
		return string(b)
	}
	// A target the data plane can't pin is refused.
	call("POST", "/data-plane", target(0, "example.com", caPem), 400)
	call("POST", "/data-plane", target(frontPort, "", caPem), 400)
	call("POST", "/data-plane", target(frontPort, "Example..com", caPem), 400)
	call("POST", "/data-plane", target(frontPort, "example.com", "not a certificate"), 400)
	call("POST", "/data-plane", target(frontPort, "example.com", caPem), 201)

	grant := func(id string, body dataGrantRequest, want int) {
		t.Helper()
		body.ID = id
		if body.PeerID == "" {
			body.PeerID = "worker-a"
		}
		body.ExpiresAt = time.Now().Add(time.Minute).UnixMilli()
		b, _ := json.Marshal(body)
		call("POST", "/data-plane/grants", string(b), want)
	}
	// An MCP token alone makes a grant; one a header can't carry doesn't.
	grant("dp:bad", dataGrantRequest{McpToken: "test token"}, 400)
	grant("dp:bad", dataGrantRequest{McpToken: strings.Repeat("t", 8193)}, 400)
	grant("dp:lease-1", dataGrantRequest{ModelToken: "test-token-model", McpToken: "test-token-mcp-1"}, 204)
	grant("dp:lease-other", dataGrantRequest{PeerID: "worker-b", McpToken: "test-token-mcp-other"}, 204)

	addr := tn.loopbackAddr(":8770")
	send := func(method, path string, headers map[string]string) int {
		t.Helper()
		req, err := http.NewRequest(method, "http://"+addr+path, strings.NewReader(`{"jsonrpc":"2.0","id":1,"method":"tools/list"}`))
		if err != nil {
			t.Fatal(err)
		}
		for k, v := range headers {
			req.Header.Set(k, v)
		}
		res, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		_, _ = io.Copy(io.Discard, res.Body)
		res.Body.Close()
		return res.StatusCode
	}
	bearer := func(token string) map[string]string { return map[string]string{"Authorization": "Bearer " + token} }
	if got := send("POST", "/mcp", bearer("test-token-mcp-1")); got != 200 {
		t.Fatalf("the lease's token got %d", got)
	}
	for name, c := range map[string]struct {
		path    string
		headers map[string]string
	}{
		"no bearer":                     {"/mcp", nil},
		"the lease's model token":       {"/mcp", bearer("test-token-model")},
		"another worker's token":        {"/mcp", bearer("test-token-mcp-other")},
		"the token as an API key":       {"/mcp", map[string]string{"X-Api-Key": "test-token-mcp-1"}},
		"the token beside an API key":   {"/mcp", map[string]string{"Authorization": "Bearer test-token-mcp-1", "X-Api-Key": "test-token-mcp-1"}},
		"the MCP token at the model":    {"/model/anthropic/v1/messages", bearer("test-token-mcp-1")},
		"the MCP token, another scheme": {"/mcp", map[string]string{"Authorization": "Basic test-token-mcp-1"}},
	} {
		if got := send("POST", c.path, c.headers); got != http.StatusForbidden {
			t.Errorf("%s: got %d, want 403", name, got)
		}
	}
	// The lease ends: its grant goes, and its token with it.
	call("DELETE", "/data-plane/grants/dp:lease-1", "", 204)
	if got := send("POST", "/mcp", bearer("test-token-mcp-1")); got != http.StatusForbidden {
		t.Errorf("after revocation got %d", got)
	}
	if len(seen) != 1 || seen[0] != "POST /mcp Bearer test-token-mcp-1" {
		t.Errorf("the front saw %q", seen)
	}

	// A coordinator started again without MCP: /mcp is no route.
	call("POST", "/data-plane", `{"port":8770,"modelTarget":"http://127.0.0.1:1"}`, 200)
	grant("dp:lease-2", dataGrantRequest{McpToken: "test-token-mcp-2"}, 204)
	if got := send("POST", "/mcp", bearer("test-token-mcp-2")); got != http.StatusNotFound {
		t.Errorf("without an MCP target got %d", got)
	}
}
