package relay

import (
	"context"
	"crypto/ed25519"
	"crypto/tls"
	"crypto/x509"
	"errors"
	"net"
	"net/http"
	"net/url"
	"time"

	"github.com/agentrail-co/software-factory/go/factory-net/internal/relayproof"
)

// Each stream gets one connection. The signed request cannot be retried on another socket.
type signer struct {
	origin      *url.URL
	node, grant string
	key         ed25519.PrivateKey
	roots       *x509.CertPool
}

func (s signer) RoundTrip(r *http.Request) (*http.Response, error) {
	addr := s.origin.Host
	if s.origin.Port() == "" {
		addr = net.JoinHostPort(s.origin.Hostname(), "443")
	}
	d := tls.Dialer{
		NetDialer: &net.Dialer{Timeout: 5 * time.Second},
		Config: &tls.Config{
			MinVersion: tls.VersionTLS13, MaxVersion: tls.VersionTLS13,
			RootCAs: s.roots, ServerName: s.origin.Hostname(), NextProtos: []string{"http/1.1"},
		},
	}
	conn, err := d.DialContext(r.Context(), "tcp", addr)
	if err != nil {
		return nil, err
	}
	req := r.Clone(r.Context())
	state := conn.(*tls.Conn).ConnectionState()
	if err := relayproof.Sign(req, s.origin.String(), s.node, s.grant, s.key, &state); err != nil {
		conn.Close()
		return nil, err
	}
	transport := http.Transport{
		DisableKeepAlives: true, DisableCompression: true, ResponseHeaderTimeout: 30 * time.Second,
		DialTLSContext: func(context.Context, string, string) (net.Conn, error) { return conn, nil },
	}
	res, err := transport.RoundTrip(req)
	if err != nil {
		conn.Close()
	}
	return res, err
}

func HTTPSWorker(origin, node, grant string, key ed25519.PrivateKey, roots *x509.CertPool) (http.Handler, error) {
	u, err := url.Parse(origin)
	if err != nil || u.Scheme != "https" || u.Hostname() == "" || origin != "https://"+u.Host || node == "" || grant == "" || len(key) != ed25519.PrivateKeySize {
		return nil, errors.New("invalid HTTPS relay configuration")
	}
	proxy := forwarding(Upstream{Origin: u}, "")
	proxy.Transport = signer{u, node, grant, key, roots}
	return workerProxy(proxy), nil
}
