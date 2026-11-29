package api

import (
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"encoding/json"
	"encoding/pem"
	"io"
	"math/big"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

const tlsHost = "worker-1.factory.internal"

func testCertificate(t *testing.T, serial int64) (cert, key []byte) {
	t.Helper()
	private, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	leaf := &x509.Certificate{
		SerialNumber: big.NewInt(serial),
		DNSNames:     []string{tlsHost},
		NotBefore:    time.Now().Add(-time.Hour),
		NotAfter:     time.Now().Add(time.Hour),
	}
	der, err := x509.CreateCertificate(rand.Reader, leaf, leaf, &private.PublicKey, private)
	if err != nil {
		t.Fatal(err)
	}
	keyDER, err := x509.MarshalECPrivateKey(private)
	if err != nil {
		t.Fatal(err)
	}
	return pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: der}),
		pem.EncodeToMemory(&pem.Block{Type: "EC PRIVATE KEY", Bytes: keyDER})
}

func TestExposeFileCertificate(t *testing.T) {
	f := newFake(runningStatus())
	f.whois["127.0.0.1"] = whoisAlice()
	_, hs := newTestServer(t, f)
	backend := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = io.WriteString(w, r.Host+" "+r.Header.Get("X-Forwarded-Proto"))
	}))
	t.Cleanup(backend.Close)
	dir := t.TempDir()
	certFile, keyFile := filepath.Join(dir, "cert.pem"), filepath.Join(dir, "key.pem")
	firstCert, firstKey := testCertificate(t, 1)
	secondCert, secondKey := testCertificate(t, 2)
	replacePEM(t, certFile, firstCert)
	replacePEM(t, keyFile, secondKey)
	request, err := json.Marshal(map[string]any{
		"port": 443, "tls": "files", "target": backend.URL,
		"tlsFiles": map[string]string{"certFile": certFile, "keyFile": keyFile},
	})
	if err != nil {
		t.Fatal(err)
	}
	code, body, _ := do(t, "POST", hs.URL+"/expose", string(request))
	if code != 400 || !strings.Contains(string(body), "private key does not match") || f.loopbackAddr(":443") != "" {
		t.Fatalf("mismatched startup key: %d %s", code, body)
	}

	replacePEM(t, keyFile, firstKey)
	code, body, _ = do(t, "POST", hs.URL+"/expose", string(request))
	if code != 201 || !strings.Contains(string(body), "https://"+tlsHost) {
		t.Fatalf("expose: %d %s", code, body)
	}
	client := certificateClient(f, firstCert, secondCert)
	get := func(serial int64) {
		t.Helper()
		res, err := client.Get("https://" + tlsHost + "/resource")
		if err != nil {
			t.Fatal(err)
		}
		defer res.Body.Close()
		body, err := io.ReadAll(res.Body)
		if err != nil {
			t.Fatal(err)
		}
		if res.StatusCode != 200 || string(body) != tlsHost+" https" || res.TLS.PeerCertificates[0].SerialNumber.Int64() != serial {
			t.Fatalf("got status %d, body %q and serial %s, want HTTPS through certificate %d",
				res.StatusCode, body, res.TLS.PeerCertificates[0].SerialNumber, serial)
		}
	}
	get(1)
	replacePEM(t, certFile, secondCert)
	get(1) // The first half of a rotation cannot replace the last matching pair.
	replacePEM(t, keyFile, secondKey)
	get(2)
}

func TestExposeTailnetCertExplainsMissingSupport(t *testing.T) {
	f := newFake(runningStatus())
	_, hs := newTestServer(t, f)
	code, body, _ := do(t, "POST", hs.URL+"/expose", `{"port":443,"target":"http://127.0.0.1:1","tls":"tailnet-cert"}`)
	if code != 409 || !strings.Contains(string(body), "enable HTTPS") || f.loopbackAddr(":443") != "" {
		t.Fatalf("unsupported tailnet certificate: %d %s", code, body)
	}
}

func TestExposeObtainsAndServesTailnetCertificate(t *testing.T) {
	f := newFake(runningStatus())
	f.whois["127.0.0.1"] = whoisAlice()
	f.st.CertDomains = []string{tlsHost}
	firstCert, firstKey := testCertificate(t, 1)
	secondCert, secondKey := testCertificate(t, 2)
	var fetches atomic.Int32
	f.certPair = func(_ context.Context, domain string) ([]byte, []byte, error) {
		if domain != tlsHost {
			t.Errorf("certificate requested for %q, want %q", domain, tlsHost)
		}
		if fetches.Add(1) == 1 {
			if f.loopbackAddr(":443") != "" {
				t.Error("listener bound before certificate acquisition")
			}
			return firstCert, firstKey, nil
		}
		return secondCert, secondKey, nil
	}
	_, hs := newTestServer(t, f)
	target, _ := privateServer(t, "proxied over HTTPS")
	code, body, _ := do(t, "POST", hs.URL+"/expose", `{"port":443,"private":true,"target":`+jsonString(target)+`,"tls":"tailnet-cert"}`)
	if code != 201 || fetches.Load() != 1 || !strings.Contains(string(body), "https://"+tlsHost) {
		t.Fatalf("expose: %d %s, %d certificate calls", code, body, fetches.Load())
	}
	// The provider can return its renewed certificate on a later handshake.
	res, err := certificateClient(f, secondCert).Get("https://" + tlsHost)
	if err != nil {
		t.Fatal(err)
	}
	defer res.Body.Close()
	body, err = io.ReadAll(res.Body)
	if err != nil || res.StatusCode != 200 || string(body) != "proxied over HTTPS" {
		t.Fatalf("served %d %s: %v", res.StatusCode, body, err)
	}
}

func replacePEM(t *testing.T, path string, data []byte) {
	t.Helper()
	temp := path + ".new"
	if err := os.WriteFile(temp, data, 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Rename(temp, path); err != nil {
		t.Fatal(err)
	}
}

func certificateClient(f *fakeTailnet, certificates ...[]byte) *http.Client {
	roots := x509.NewCertPool()
	for _, cert := range certificates {
		roots.AppendCertsFromPEM(cert)
	}
	return &http.Client{
		Timeout: 5 * time.Second,
		Transport: &http.Transport{
			DisableKeepAlives: true,
			TLSClientConfig:   &tls.Config{RootCAs: roots},
			DialContext: func(ctx context.Context, network, _ string) (net.Conn, error) {
				var d net.Dialer
				return d.DialContext(ctx, network, f.loopbackAddr(":443"))
			},
		},
	}
}
