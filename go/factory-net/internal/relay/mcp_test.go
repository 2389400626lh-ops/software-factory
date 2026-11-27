package relay

import (
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"io"
	"math/big"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"testing"
	"time"
)

// otherCA is a self-signed certificate for example.com that httptest's servers don't present:
// what a listener that took the front's port would trust itself as.
func otherCA(t *testing.T) *x509.CertPool {
	t.Helper()
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	template := &x509.Certificate{
		SerialNumber: big.NewInt(1), Subject: pkix.Name{CommonName: "example.com"}, DNSNames: []string{"example.com"},
		NotBefore: time.Now().Add(-time.Hour), NotAfter: time.Now().Add(time.Hour),
		IsCA: true, BasicConstraintsValid: true, KeyUsage: x509.KeyUsageCertSign | x509.KeyUsageDigitalSignature,
	}
	der, err := x509.CreateCertificate(rand.Reader, template, template, &key.PublicKey, key)
	if err != nil {
		t.Fatal(err)
	}
	cert, err := x509.ParseCertificate(der)
	if err != nil {
		t.Fatal(err)
	}
	pool := x509.NewCertPool()
	pool.AddCert(cert)
	return pool
}

// mcpFront is a stand-in for the coordinator's MCP TLS front: a TLS server whose certificate the
// data plane pins (httptest's, issued for example.com).
func mcpFront(t *testing.T, handler http.HandlerFunc) (Upstream, *x509.CertPool) {
	t.Helper()
	s := httptest.NewTLSServer(handler)
	t.Cleanup(s.Close)
	u, err := url.Parse(s.URL)
	if err != nil {
		t.Fatal(err)
	}
	roots := x509.NewCertPool()
	roots.AddCert(s.Certificate())
	return Upstream{Origin: u, TLS: &tls.Config{ServerName: "example.com", RootCAs: roots, MinVersion: tls.VersionTLS12}}, roots
}

func TestMCPLaneAtBothHops(t *testing.T) {
	_, other := upstream(t, func(w http.ResponseWriter, r *http.Request) {
		t.Errorf("an MCP request reached the model or Git upstream: %s", r.URL.Path)
	})
	front, _ := mcpFront(t, func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer test-token-mcp" {
			t.Error("the run token wasn't forwarded")
		}
		if r.Header.Get("Factory-Net-Remote-Addr") != "" {
			t.Error("forwarded forged identity")
		}
		_, _ = io.WriteString(w, r.Method+" "+r.RequestURI)
	})
	plane := DataPlane(other, other, front, func(*http.Request) context.Context { return context.Background() })
	_, next := upstream(t, plane.ServeHTTP)
	worker := Worker(next)
	for _, row := range []struct {
		method, path string
		forwarded    bool
	}{
		{"POST", "/mcp", true},
		{"GET", "/mcp", true},
		{"DELETE", "/mcp", true},
		{"PUT", "/mcp", false},
		{"POST", "/mcp/", false},
		{"POST", "/mcp/tools", false},
		{"POST", "/mcp?session=1", false},
		{"POST", "/mcp?", false},
		{"POST", "/%6dcp", false},
		{"POST", "/model/mcp", false},
		{"POST", "/mcpx", false},
	} {
		for name, h := range map[string]http.Handler{"relay": worker, "data plane": plane} {
			req := httptest.NewRequest(row.method, row.path, nil)
			req.Header.Set("Authorization", "Bearer test-token-mcp")
			req.Header.Set("Factory-Net-Remote-Addr", "test-forged-address")
			res := httptest.NewRecorder()
			h.ServeHTTP(res, req)
			if row.forwarded {
				if res.Code != http.StatusOK || res.Body.String() != row.method+" /mcp" {
					t.Errorf("%s %s at the %s: got %d %q", row.method, row.path, name, res.Code, res.Body.String())
				}
			} else if res.Code != http.StatusNotFound {
				t.Errorf("%s %s at the %s: got %d, want 404", row.method, row.path, name, res.Code)
			}
		}
	}
	// An upgrade is never an MCP request.
	req := httptest.NewRequest("GET", "/mcp", nil)
	req.Header.Set("Upgrade", "websocket")
	res := httptest.NewRecorder()
	plane.ServeHTTP(res, req)
	if res.Code != http.StatusNotFound {
		t.Errorf("upgrade got %d", res.Code)
	}
}

func TestMCPLaneNeedsATargetAndAGrant(t *testing.T) {
	_, other := upstream(t, func(w http.ResponseWriter, r *http.Request) { _, _ = io.WriteString(w, "other") })
	// No MCP target: /mcp is not a route at the data plane.
	plane := DataPlane(other, other, Upstream{}, func(*http.Request) context.Context { return context.Background() })
	res := httptest.NewRecorder()
	plane.ServeHTTP(res, httptest.NewRequest("POST", "/mcp", nil))
	if res.Code != http.StatusNotFound {
		t.Errorf("without a target got %d", res.Code)
	}
	front, _ := mcpFront(t, func(w http.ResponseWriter, r *http.Request) { _, _ = io.WriteString(w, "mcp") })
	refused := DataPlane(other, other, front, func(*http.Request) context.Context { return nil })
	res = httptest.NewRecorder()
	refused.ServeHTTP(res, httptest.NewRequest("POST", "/mcp", nil))
	if res.Code != http.StatusForbidden {
		t.Errorf("without a grant got %d", res.Code)
	}
	ended, cancel := context.WithCancel(context.Background())
	cancel()
	res = httptest.NewRecorder()
	DataPlane(other, other, front, func(*http.Request) context.Context { return ended }).
		ServeHTTP(res, httptest.NewRequest("POST", "/mcp", nil))
	if res.Code != http.StatusForbidden {
		t.Errorf("with an ended grant got %d", res.Code)
	}
}

func TestMCPLanePinsTheFrontsCertificate(t *testing.T) {
	_, other := upstream(t, func(w http.ResponseWriter, r *http.Request) {})
	reached := false
	front, _ := mcpFront(t, func(w http.ResponseWriter, r *http.Request) { reached = true })
	for name, cfg := range map[string]*tls.Config{
		"another CA":          {ServerName: "example.com", RootCAs: otherCA(t), MinVersion: tls.VersionTLS12},
		"another server name": {ServerName: "gateway.factory.internal", RootCAs: front.TLS.RootCAs, MinVersion: tls.VersionTLS12},
	} {
		plane := DataPlane(other, other, Upstream{Origin: front.Origin, TLS: cfg}, func(*http.Request) context.Context { return context.Background() })
		res := httptest.NewRecorder()
		plane.ServeHTTP(res, httptest.NewRequest("POST", "/mcp", strings.NewReader("{}")))
		if res.Code != http.StatusBadGateway {
			t.Errorf("%s: got %d, want 502", name, res.Code)
		}
	}
	if reached {
		t.Error("a request reached the front through an unpinned connection")
	}
}
