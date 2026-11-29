package api

import (
	"context"
	"crypto/tls"
	"errors"
	"io"
	"net"
	"net/http"
	"net/url"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"time"

	"github.com/agentrail-co/software-factory/go/factory-net/internal/relayproof"
)

// HTTPSPlane is available through the owner socket on a standalone git-proxy.
type HTTPSPlane struct {
	MembershipSocket string `json:"membershipSocket"`
	Origin           string `json:"origin"`
	BindIP           string `json:"bindIp"`
	CertFile         string `json:"certFile"`
	KeyFile          string `json:"keyFile"`
}

func (h HTTPSPlane) listen(port int) (net.Listener, error) {
	u, err := url.Parse(h.Origin)
	if err != nil || u.Scheme != "https" || h.Origin != "https://"+u.Host ||
		u.Hostname() == "" || strings.Contains(u.Host, "*") || net.ParseIP(h.BindIP) == nil {
		return nil, errors.New("expected exact HTTPS origin and bind IP")
	}
	if !filepath.IsAbs(h.MembershipSocket) || checkPrivateSocket(h.MembershipSocket) != nil {
		return nil, errors.New("expected owner-only device directory socket")
	}
	cert, err := tls.LoadX509KeyPair(h.CertFile, h.KeyFile)
	if err != nil {
		return nil, errors.New("invalid HTTPS certificate files")
	}
	ln, err := net.Listen("tcp", net.JoinHostPort(h.BindIP, strconv.Itoa(port)))
	if err != nil {
		return nil, err
	}
	return tls.NewListener(ln, &tls.Config{
		MinVersion: tls.VersionTLS13, MaxVersion: tls.VersionTLS13,
		Certificates: []tls.Certificate{cert}, NextProtos: []string{"http/1.1"},
	}), nil
}

type Device struct {
	Node string `json:"node"`
	Key  string `json:"key"`
}

var nodeName = regexp.MustCompile("^[A-Za-z0-9][A-Za-z0-9_.-]{0,62}$")
var fingerprint = regexp.MustCompile("^sha256:[0-9a-f]{64}$")

type nonceEntry struct {
	key, nonce string
	until      time.Time
}
type nonceCache struct {
	queue []nonceEntry
	seen  map[string]map[string]bool
	clock time.Time
}

// Caller holds s.mu. Keep a monotonic lower bound on wall time across clock rollback.
func (c *nonceCache) now() time.Time {
	t := time.Now()
	if c.clock.IsZero() || t.UnixMilli() > c.clock.Add(t.Sub(c.clock)).UnixMilli() {
		c.clock = t
	}
	return c.clock.Add(t.Sub(c.clock))
}
func (c *nonceCache) accept(key, nonce string, now time.Time) bool {
	for len(c.queue) > 0 && c.queue[0].until.Before(now) {
		old := c.queue[0]
		c.queue = c.queue[1:]
		delete(c.seen[old.key], old.nonce)
		if len(c.seen[old.key]) == 0 {
			delete(c.seen, old.key)
		}
	}
	if len(c.queue) >= 32768 || len(c.seen[key]) >= 4096 || c.seen[key][nonce] {
		return false
	}
	if c.seen == nil {
		c.seen = make(map[string]map[string]bool)
	}
	if c.seen[key] == nil {
		c.seen[key] = make(map[string]bool)
	}
	c.seen[key][nonce] = true
	c.queue = append(c.queue, nonceEntry{key, nonce, now.Add(2 * time.Minute)})
	return true
}

type verifiedGrant struct{}

func (config HTTPSPlane) directoryTransport() *http.Transport {
	return &http.Transport{ResponseHeaderTimeout: 2 * time.Second, DisableKeepAlives: true, DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
		if err := checkPrivateSocket(config.MembershipSocket); err != nil {
			return nil, err
		}
		return (&net.Dialer{Timeout: 2 * time.Second}).DialContext(ctx, "unix", config.MembershipSocket)
	}}
}

// The private socket goes away on coordinator death, even when the git proxy survives.
func (config HTTPSPlane) generation() (io.ReadCloser, error) {
	req, _ := http.NewRequest(http.MethodGet, "http://localhost/generation", nil)
	res, err := config.directoryTransport().RoundTrip(req)
	if err != nil {
		return nil, err
	}
	if res.StatusCode != http.StatusOK || res.ContentLength == 0 {
		res.Body.Close()
		return nil, errors.New("coordinator generation unavailable")
	}
	return res.Body, nil
}

func (s *Server) httpsAdmission(config HTTPSPlane, next http.Handler) http.Handler {
	origin := config.Origin
	u, _ := url.Parse(origin)
	transport := config.directoryTransport()
	active := func(ctx context.Context, g *dataGrant) bool {
		ctx, cancel := context.WithTimeout(ctx, 2*time.Second)
		defer cancel()
		q, _ := http.NewRequestWithContext(ctx, "GET", "http://localhost/worker", nil)
		role := "worker"
		if g.mcpClient {
			role = "mcp_client"
		}
		q.Header.Set("X-Device-Role", role)
		q.Header.Set("X-Factory-Grant", g.id)
		q.Header.Set("X-Factory-Node", g.device.Node)
		q.Header.Set("X-Device-Key", g.device.Key)
		res, err := transport.RoundTrip(q)
		if err != nil {
			return false
		}
		defer res.Body.Close()
		return res.StatusCode == 204
	}
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		deny := func() {
			w.Header().Set("Connection", "close")
			_ = http.NewResponseController(w).SetReadDeadline(time.Now())
			http.Error(w, "worker grant required", 403)
		}
		if r.Host != u.Host || r.TLS == nil || r.RequestURI != r.URL.RequestURI() {
			deny()
			return
		}
		ipWithoutSNI := r.TLS.ServerName == "" && net.ParseIP(u.Hostname()) != nil
		if r.TLS.ServerName != u.Hostname() && !ipWithoutSNI {
			deny()
			return
		}
		exporter, err := relayproof.Exporter(r.TLS)
		if err != nil {
			deny()
			return
		}
		id := r.Header.Get("X-Factory-Grant")
		kind, value := requestCapability(r)
		s.mu.Lock()
		g := s.grants[id]
		now := s.relayNonces.now()
		if g == nil || g.device == nil || g.device.Node != r.Header.Get("X-Factory-Node") ||
			value == "" || s.grantKeys[dataKey(g.device.Key, kind, value)] != g ||
			!g.live(now) || g.streams >= 32 || s.closing {
			s.mu.Unlock()
			deny()
			return
		}
		s.mu.Unlock()
		if !relayproof.Valid(r, origin, g.device.Key, exporter, now) {
			deny()
			return
		}
		if !active(r.Context(), g) {
			deny()
			return
		}
		if kind == "git" && (s.gitProxy == nil || !s.gitProxy.AllowsRelay(r)) {
			deny()
			return
		}
		s.mu.Lock()
		now = s.relayNonces.now()
		if s.grants[id] != g || !relayproof.Fresh(r, now) || !g.live(now) || g.streams >= 32 ||
			!s.relayNonces.accept(g.device.Key, r.Header.Get("X-Device-Nonce"), now) {
			s.mu.Unlock()
			deny()
			return
		}
		g.streams++
		s.mu.Unlock()
		defer func() { s.mu.Lock(); g.streams--; s.mu.Unlock() }()
		next.ServeHTTP(w, r.WithContext(context.WithValue(r.Context(), verifiedGrant{}, g.ctx)))
	})
}

// Only the owner socket can inspect readiness or an installed binding.
func (s *Server) planeStatus(w http.ResponseWriter, r *http.Request) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.dataPlane == nil || s.closing {
		w.WriteHeader(503)
		return
	}
	if id := r.PathValue("id"); id != "" {
		g := s.grants[id]
		if g == nil || !g.live(time.Now()) {
			w.WriteHeader(404)
			return
		}
		if g.device != nil {
			writeJSON(w, 200, struct {
				*Device
				RemainingMs int64 `json:"remainingMs"`
			}{g.device, min(g.expiresAt-time.Now().UnixMilli(), time.Until(g.deadline).Milliseconds())})
		} else {
			writeJSON(w, 200, map[string]any{"peerId": g.keys[0].peer, "mcpClient": g.mcpClient})
		}
		return
	}
	if s.dataPlane.https == nil {
		writeJSON(w, 200, map[string]any{"transport": "tailnet", "port": s.dataPlane.info.Port})
		return
	}
	writeJSON(w, 200, s.dataPlane.https)
}

// Revoke every stream immediately on directory retirement, forget or role change.
func (s *Server) revokeDevice(w http.ResponseWriter, r *http.Request) {
	key := r.PathValue("key")
	if !fingerprint.MatchString(key) {
		w.WriteHeader(400)
		return
	}
	s.mu.Lock()
	for _, g := range s.grants {
		if g.device != nil && g.device.Key == key {
			s.removeDataGrant(g)
		}
	}
	s.mu.Unlock()
	if s.saveGrantRevocations() != nil {
		w.WriteHeader(503)
		return
	}
	w.WriteHeader(204)
}
