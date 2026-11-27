package api

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httputil"
	"net/url"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"syscall"
	"time"

	"tailscale.com/ipn/ipnstate"
)

type exposure struct {
	info Exposure
	ln   net.Listener
	srv  *http.Server
}

// Expose makes a local server reachable on the tailnet at the given port.
func (s *Server) Expose(req ExposeRequest) (Exposure, error) {
	if req.TLS == "" {
		req.TLS = TLSNone
	}
	if req.Port < 1 || req.Port > 65535 {
		return Exposure{}, &apiError{http.StatusBadRequest, CodeBadRequest, fmt.Sprintf("port %d out of range 1-65535", req.Port)}
	}
	if req.TLS != TLSNone && req.TLS != TLSTailnetCert {
		return Exposure{}, &apiError{http.StatusBadRequest, CodeBadRequest, fmt.Sprintf("tls must be %q or %q, got %q", TLSNone, TLSTailnetCert, req.TLS)}
	}
	target, err := parseTarget(req.Target)
	if err != nil {
		return Exposure{}, &apiError{http.StatusBadRequest, CodeBadRequest, err.Error()}
	}

	if req.Private {
		if err := checkPrivateSocket(target.unix); err != nil {
			return Exposure{}, &apiError{http.StatusBadRequest, CodeBadRequest, err.Error()}
		}
		target.private = true
	}

	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closing || s.exposed[req.Port] != nil || (s.dataPlane != nil && s.dataPlane.info.Port == req.Port) {
		return Exposure{}, &apiError{http.StatusConflict, CodeConflict, fmt.Sprintf("tailnet port %d is already exposed", req.Port)}
	}
	listen := s.tn.Listen
	if req.TLS == TLSTailnetCert {
		listen = s.tn.ListenTLS
	}
	ln, err := listen(":" + strconv.Itoa(req.Port))
	if err != nil {
		return Exposure{}, &apiError{http.StatusConflict, CodeConflict, fmt.Sprintf("listen on tailnet port %d: %v", req.Port, err)}
	}
	e := &exposure{
		info: Exposure{Port: req.Port, Target: req.Target, TLS: req.TLS},
		ln:   ln,
		srv: &http.Server{
			Handler:           target.reverseProxy(s.logf),
			ReadHeaderTimeout: 10 * time.Second,
		},
	}
	s.exposed[req.Port] = e
	go func() {
		if err := e.srv.Serve(ln); err != nil && !errors.Is(err, http.ErrServerClosed) {
			s.logf("expose: tailnet port %d stopped: %v", req.Port, err)
		}
	}()
	s.logf("expose: tailnet port %d -> %s (tls=%s)", req.Port, req.Target, req.TLS)
	return e.info, nil
}

// Unexpose stops serving a tailnet port. It reports whether it was exposed.
func (s *Server) Unexpose(ctx context.Context, port int) bool {
	s.mu.Lock()
	e, ok := s.exposed[port]
	delete(s.exposed, port)
	s.mu.Unlock()
	if !ok {
		return false
	}
	_ = e.srv.Shutdown(ctx)
	_ = e.ln.Close()
	s.logf("expose: tailnet port %d closed", port)
	return true
}

// Close stops every exposure.
func (s *Server) Close(ctx context.Context) {
	s.mu.Lock()
	s.closing = true
	for id, revoked := range s.revokedGrants {
		revoked.timer.Stop()
		delete(s.revokedGrants, id)
	}
	ports := make([]int, 0, len(s.exposed))
	for p := range s.exposed {
		ports = append(ports, p)
	}
	s.mu.Unlock()
	s.stopDataPlane()
	for _, p := range ports {
		s.Unexpose(ctx, p)
	}
}

// Exposures lists the exposures, with URLs when st knows the node's name.
func (s *Server) Exposures(st *ipnstate.Status) []Exposure {
	s.mu.Lock()
	out := make([]Exposure, 0, len(s.exposed))
	for _, e := range s.exposed {
		out = append(out, e.info)
	}
	s.mu.Unlock()
	slices.SortFunc(out, func(a, b Exposure) int { return a.Port - b.Port })
	if st != nil && st.Self != nil && st.Self.DNSName != "" {
		host := strings.TrimSuffix(st.Self.DNSName, ".")
		for i := range out {
			out[i].URL = exposureURL(host, out[i])
		}
	}
	return out
}

func exposureURL(host string, e Exposure) string {
	scheme, def := "http", 80
	if e.TLS == TLSTailnetCert {
		scheme, def = "https", 443
	}
	if e.Port == def {
		return scheme + "://" + host
	}
	return scheme + "://" + net.JoinHostPort(host, strconv.Itoa(e.Port))
}

func (s *Server) handleListExposed(w http.ResponseWriter, r *http.Request) {
	st, _ := s.tn.Status(r.Context())
	writeJSON(w, http.StatusOK, s.Exposures(st))
}

func (s *Server) handleExpose(w http.ResponseWriter, r *http.Request) {
	var req ExposeRequest
	dec := json.NewDecoder(io.LimitReader(r.Body, 64<<10))
	dec.DisallowUnknownFields()
	if err := dec.Decode(&req); err != nil {
		writeError(w, http.StatusBadRequest, CodeBadRequest, "invalid JSON body: "+err.Error())
		return
	}
	if req.TLS == TLSTailnetCert && !s.running(w, r.Context()) {
		return
	}
	e, err := s.Expose(req)
	if err != nil {
		writeAPIError(w, err)
		return
	}
	st, _ := s.tn.Status(r.Context())
	if st != nil && st.Self != nil && st.Self.DNSName != "" {
		e.URL = exposureURL(strings.TrimSuffix(st.Self.DNSName, "."), e)
	}
	writeJSON(w, http.StatusCreated, e)
}

func (s *Server) handleUnexpose(w http.ResponseWriter, r *http.Request) {
	port, err := strconv.Atoi(r.PathValue("port"))
	if err != nil {
		writeError(w, http.StatusBadRequest, CodeBadRequest, "port must be a number")
		return
	}
	if !s.Unexpose(r.Context(), port) {
		writeError(w, http.StatusNotFound, CodeNotFound, fmt.Sprintf("tailnet port %d is not exposed", port))
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

// target is where an exposure forwards requests.
type target struct {
	origin  *url.URL // scheme and host used on the outgoing request
	unix    string   // socket path, when the target is a Unix socket
	private bool
}

// parseTarget accepts a loopback HTTP origin or "unix:/abs/path". Anything
// else is refused: an exposure must not turn the node into an open relay.
func parseTarget(raw string) (*target, error) {
	if path, ok := strings.CutPrefix(raw, "unix:"); ok {
		if !strings.HasPrefix(path, "/") {
			return nil, fmt.Errorf("target %q: unix socket path must be absolute", raw)
		}
		return &target{origin: &url.URL{Scheme: "http", Host: "localhost"}, unix: path}, nil
	}
	u, err := url.Parse(raw)
	if err != nil || u.Scheme != "http" || u.Host == "" {
		return nil, fmt.Errorf("target %q: want http://127.0.0.1:<port> or unix:/path", raw)
	}
	if (u.Path != "" && u.Path != "/") || u.RawQuery != "" || u.User != nil {
		return nil, fmt.Errorf("target %q: want an origin only, with no path, query or credentials", raw)
	}
	switch u.Hostname() {
	case "127.0.0.1", "::1", "localhost":
	default:
		return nil, fmt.Errorf("target %q: host must be loopback (127.0.0.1, ::1 or localhost)", raw)
	}
	return &target{origin: &url.URL{Scheme: "http", Host: u.Host}}, nil
}

func (t *target) reverseProxy(logf func(string, ...any)) http.Handler {
	tr := &http.Transport{
		MaxIdleConnsPerHost: 16,
		IdleConnTimeout:     90 * time.Second,
	}
	if t.unix != "" {
		path := t.unix
		tr.DialContext = func(ctx context.Context, _, _ string) (net.Conn, error) {
			if t.private {
				if err := checkPrivateSocket(path); err != nil {
					return nil, err
				}
			}
			var d net.Dialer
			return d.DialContext(ctx, "unix", path)
		}
	}
	return &httputil.ReverseProxy{
		Transport: tr,
		Rewrite: func(pr *httputil.ProxyRequest) {
			pr.SetURL(t.origin)
			pr.Out.Host = pr.In.Host
			stripOwnHeaders(pr.Out.Header)
			// RemoteAddr is the peer's tailnet ip:port, set by tsnet.
			pr.Out.Header.Set(HeaderRemoteAddr, pr.In.RemoteAddr)
			pr.SetXForwarded()
		},
		ErrorHandler: func(w http.ResponseWriter, r *http.Request, err error) {
			logf("expose: forwarding to %s failed: %v", t.origin.Host, err)
			writeError(w, http.StatusBadGateway, CodeUnavailable, "the local server behind this port did not answer")
		},
	}
}

func checkPrivateSocket(path string) error {
	if path == "" || filepath.Clean(path) != path {
		return errors.New("private exposure requires a Unix socket with a clean absolute path")
	}
	dir, err := os.Lstat(filepath.Dir(path))
	if err != nil || !dir.IsDir() || dir.Mode().Perm() != 0o700 || !ownedByUser(dir) {
		return errors.New("private exposure requires an owner-only 0700 socket directory")
	}
	sock, err := os.Lstat(path)
	if err != nil || sock.Mode().Type() != os.ModeSocket || sock.Mode().Perm() != 0o600 || !ownedByUser(sock) {
		return errors.New("private exposure requires an owner-only 0600 socket")
	}
	return nil
}

func ownedByUser(fi os.FileInfo) bool {
	st, ok := fi.Sys().(*syscall.Stat_t)
	return ok && int(st.Uid) == os.Geteuid()
}

type apiError struct {
	status int
	code   string
	msg    string
}

func (e *apiError) Error() string { return e.msg }

func writeAPIError(w http.ResponseWriter, err error) {
	var ae *apiError
	if errors.As(err, &ae) {
		writeError(w, ae.status, ae.code, ae.msg)
		return
	}
	writeError(w, http.StatusInternalServerError, CodeInternal, err.Error())
}
