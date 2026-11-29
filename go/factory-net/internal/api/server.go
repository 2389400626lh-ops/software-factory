package api

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/netip"
	"strings"
	"sync"
	"time"

	"github.com/agentrail-co/software-factory/go/factory-net/internal/gitproxy"

	"tailscale.com/client/tailscale/apitype"
	"tailscale.com/ipn/ipnstate"
)

// Tailnet is what the API needs from the embedded Tailscale node. The real
// implementation wraps tsnet.Server; tests use a fake.
type Tailnet interface {
	Status(ctx context.Context) (*ipnstate.Status, error)
	// WhoIs returns ErrPeerNotFound when no node owns addr.
	WhoIs(ctx context.Context, addr string) (*apitype.WhoIsResponse, error)
	// Listen listens for TCP on the tailnet only, e.g. ":80".
	Listen(addr string) (net.Listener, error)
	// CertPair returns a PEM chain and key for this node from its local Tailscale client.
	CertPair(ctx context.Context, domain string) (certPEM, keyPEM []byte, err error)
	// Dial opens a TCP connection over the tailnet.
	Dial(ctx context.Context, addr string) (net.Conn, error)
}

// ErrPeerNotFound is returned by Tailnet.WhoIs for an unknown address.
var ErrPeerNotFound = errors.New("no tailnet node has that address")

// Config configures a Server.
type Config struct {
	GitProxy *gitproxy.Proxy
	// StateDir holds durable data-plane revocations. Empty uses memory only.
	StateDir string
	// GitDataPort is the fixed loopback TCP port used by the embedded Git proxy.
	GitDataPort int
	Tailnet     Tailnet
	ControlURL  string
	Build       BuildInfo
	// Logf logs one line per notable event. Defaults to discarding.
	Logf func(format string, args ...any)
	// DialTimeout bounds outbound proxy dials. Defaults to 5s.
	DialTimeout time.Duration
}

// Server serves the local API.
type Server struct {
	gitProxy    *gitproxy.Proxy
	gitDataPort int
	tn          Tailnet
	controlURL  string
	build       BuildInfo
	logf        func(string, ...any)
	dialTimeout time.Duration
	proxy       *outboundProxy

	mu                sync.Mutex
	exposed           map[int]*exposure
	dataPlane         *exposure
	grants            map[string]*dataGrant
	grantKeys         map[dataGrantKey]*dataGrant
	revokedGrants     map[string]*grantRevocation
	revocationLoadErr error
	relayNonces       nonceCache
	closing           bool

	revocationPath        string
	revocationWriteMu     sync.Mutex
	writeGrantRevocations func(string, map[string]int64) error
}

// New returns a Server. Call Handler for its routes and Close on shutdown.
func New(c Config) *Server {
	s := &Server{
		gitProxy:              c.GitProxy,
		gitDataPort:           c.GitDataPort,
		tn:                    c.Tailnet,
		controlURL:            c.ControlURL,
		build:                 c.Build,
		logf:                  c.Logf,
		dialTimeout:           c.DialTimeout,
		exposed:               map[int]*exposure{},
		grants:                map[string]*dataGrant{},
		grantKeys:             map[dataGrantKey]*dataGrant{},
		revokedGrants:         map[string]*grantRevocation{},
		writeGrantRevocations: writeGrantRevocations,
	}
	if s.logf == nil {
		s.logf = func(string, ...any) {}
	}
	if s.dialTimeout == 0 {
		s.dialTimeout = 5 * time.Second
	}
	s.proxy = newOutboundProxy(s)
	// Load before constructing the handler, so no install can race recovery.
	if c.StateDir != "" {
		s.mu.Lock()
		s.revocationLoadErr = s.loadGrantRevocations(c.StateDir)
		s.mu.Unlock()
		if s.revocationLoadErr != nil {
			s.logf("load data-plane revocations: %v", s.revocationLoadErr)
		}
	}
	return s
}

// Handler returns the API routes.
func (s *Server) Handler() http.Handler {
	mux := http.NewServeMux()
	if s.gitProxy != nil {
		mux.Handle("/git/", GitHandler(s.gitProxy))
	}
	mux.HandleFunc("GET /status", s.handleStatus)
	s.mountPlane(mux)
	mux.HandleFunc("GET /whois", s.handleWhoIs)
	mux.HandleFunc("GET /expose", s.handleListExposed)
	mux.HandleFunc("POST /expose", s.handleExpose)
	mux.HandleFunc("DELETE /expose/{port}", s.handleUnexpose)
	mux.Handle("/proxy/{scheme}/{hostport}/{rest...}", s.proxy)
	// Everything else gets a JSON error, like the rest of the API.
	mux.HandleFunc("/", func(w http.ResponseWriter, r *http.Request) {
		switch p := r.URL.Path; {
		case p == "/status" || p == "/data-plane" || p == "/whois" || p == "/expose" || strings.HasPrefix(p, "/expose/"):
			writeError(w, http.StatusMethodNotAllowed, CodeMethodNotAllowed, r.Method+" is not allowed on "+p)
		default:
			writeError(w, http.StatusNotFound, CodeNotFound, "no such endpoint: "+r.Method+" "+p)
		}
	})
	return mux
}

func (s *Server) handleStatus(w http.ResponseWriter, r *http.Request) {
	st, err := s.tn.Status(r.Context())
	if err != nil {
		writeError(w, http.StatusServiceUnavailable, CodeUnavailable, "tailscale status: "+err.Error())
		return
	}
	writeJSON(w, http.StatusOK, StatusFrom(st, s.build, s.controlURL, s.Exposures(st)))
}

func (s *Server) handleWhoIs(w http.ResponseWriter, r *http.Request) {
	addr := r.URL.Query().Get("addr")
	if err := validateWhoIsAddr(addr); err != nil {
		writeError(w, http.StatusBadRequest, CodeBadRequest, err.Error())
		return
	}
	if !s.running(w, r.Context()) {
		return
	}
	res, err := s.tn.WhoIs(r.Context(), addr)
	switch {
	case errors.Is(err, ErrPeerNotFound):
		writeError(w, http.StatusNotFound, CodeNotFound, fmt.Sprintf("no tailnet node has address %s", addr))
	case err != nil:
		writeError(w, http.StatusServiceUnavailable, CodeUnavailable, "whois: "+err.Error())
	default:
		writeJSON(w, http.StatusOK, WhoIsFrom(res))
	}
}

// validateWhoIsAddr accepts "ip" or "ip:port" (IPv6 in brackets with a port).
func validateWhoIsAddr(addr string) error {
	if addr == "" {
		return errors.New("missing addr: pass ip or ip:port, e.g. addr=100.64.0.1:51234")
	}
	if _, err := netip.ParseAddrPort(addr); err == nil {
		return nil
	}
	if _, err := netip.ParseAddr(addr); err == nil {
		return nil
	}
	return fmt.Errorf("invalid addr %q: want ip or ip:port", addr)
}

// running writes 503 not_running unless the node is on the tailnet.
func (s *Server) running(w http.ResponseWriter, ctx context.Context) bool {
	st, err := s.tn.Status(ctx)
	if err != nil {
		writeError(w, http.StatusServiceUnavailable, CodeUnavailable, "tailscale status: "+err.Error())
		return false
	}
	if st.BackendState != "Running" {
		writeError(w, http.StatusServiceUnavailable, CodeNotRunning,
			"node is not on the tailnet yet (backend state "+st.BackendState+")")
		return false
	}
	return true
}

func writeJSON(w http.ResponseWriter, code int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(code)
	enc := json.NewEncoder(w)
	enc.SetIndent("", "  ")
	_ = enc.Encode(v)
}

func writeError(w http.ResponseWriter, code int, errCode, msg string) {
	// Marks the error as factory-net's own, so a client of /proxy can tell
	// it apart from an error the remote server returned.
	w.Header().Set(HeaderError, errCode)
	writeJSON(w, code, ErrorBody{Error: ErrorDetail{Code: errCode, Message: msg}})
}

// stripOwnHeaders removes every Factory-Net-* header, whatever its case.
func stripOwnHeaders(h http.Header) {
	for k := range h {
		if len(k) >= len(HeaderPrefix) && strings.EqualFold(k[:len(HeaderPrefix)], HeaderPrefix) {
			delete(h, k)
		}
	}
}

// StandaloneHandler exposes only git and relay control operations on the owner's socket.
func (s *Server) StandaloneHandler() http.Handler {
	mux := http.NewServeMux()
	mux.Handle("/git/", GitHandler(s.gitProxy))
	s.mountPlane(mux)
	return mux
}
func (s *Server) mountPlane(mux *http.ServeMux) {
	mux.HandleFunc("DELETE /data-plane/devices/{key}", s.revokeDevice)
	mux.HandleFunc("GET /data-plane", s.planeStatus)
	mux.HandleFunc("GET /data-plane/grants/{id}", s.planeStatus)
	mux.HandleFunc("POST /data-plane", s.handleDataPlane)
	mux.HandleFunc("DELETE /data-plane", s.handleStopDataPlane)
	mux.HandleFunc("POST /data-plane/grants", s.handleInstallDataGrant)
	mux.HandleFunc("PUT /data-plane/grants/{id}", s.handleRenewDataGrant)
	mux.HandleFunc("DELETE /data-plane/grants/{id}", s.handleRevokeDataGrant)
}
