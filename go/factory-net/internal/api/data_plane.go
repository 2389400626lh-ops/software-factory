package api

import (
	"context"
	"crypto/tls"
	"crypto/x509"
	"encoding/json"
	"errors"
	"io"
	"log"
	"net"
	"net/http"
	"net/url"
	"regexp"
	"strconv"
	"sync/atomic"
	"time"

	"github.com/agentrail-co/software-factory/go/factory-net/internal/relay"
	"tailscale.com/client/tailscale/apitype"
)

const factoryCapability = "agentrail.dev/cap/factory"

// DataPlaneRequest opens a separate tailnet port for the worker relay.
type DataPlaneRequest struct {
	HTTPS       *HTTPSPlane `json:"https,omitempty"`
	Port        int         `json:"port"`
	ModelTarget string      `json:"modelTarget"`
	Owner       string      `json:"owner,omitempty"`
	// MCP is the coordinator's MCP gateway, its TLS front on loopback (P2-F48): a worker's /mcp
	// goes there, under the lease grant that names its bearer. Absent: /mcp is 404.
	MCP *MCPTarget `json:"mcp,omitempty"`
}

// MCPTarget is the MCP gateway's loopback TLS front: its port, and the name and certificate it
// presents, which the data plane pins.
type MCPTarget struct {
	Port       int    `json:"port"`
	ServerName string `json:"serverName"`
	CAPEM      string `json:"caPem"`
}

var mcpServerName = regexp.MustCompile(`^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)*$`)

// upstream checks the target and pins its certificate. Undefined target: no MCP lane.
func (m *MCPTarget) upstream() (relay.Upstream, bool) {
	if m == nil {
		return relay.Upstream{}, true
	}
	roots := x509.NewCertPool()
	if m.Port < 1 || m.Port > 65535 || len(m.ServerName) > 253 || !mcpServerName.MatchString(m.ServerName) ||
		len(m.CAPEM) > 16<<10 || !roots.AppendCertsFromPEM([]byte(m.CAPEM)) {
		return relay.Upstream{}, false
	}
	return relay.Upstream{
		Origin: &url.URL{Scheme: "https", Host: net.JoinHostPort("127.0.0.1", strconv.Itoa(m.Port))},
		TLS:    &tls.Config{ServerName: m.ServerName, RootCAs: roots, MinVersion: tls.VersionTLS12},
	}, true
}

func (s *Server) handleDataPlane(w http.ResponseWriter, r *http.Request) {
	var req DataPlaneRequest
	if !readDataJSON(w, r, &req, false) {
		return
	}
	if req.Port < 1 || req.Port > 65535 {
		writeError(w, http.StatusBadRequest, CodeBadRequest, "data-plane port must be 1-65535")
		return
	}
	model, err := parseTarget(req.ModelTarget)
	if err != nil || model.origin.Hostname() == "localhost" && model.unix == "" {
		writeError(w, http.StatusBadRequest, CodeBadRequest, "modelTarget must be a literal loopback HTTP origin or an absolute Unix socket")
		return
	}
	mcp, valid := req.MCP.upstream()
	if !valid {
		writeError(w, http.StatusBadRequest, CodeBadRequest, "mcp must name a loopback port, a server name and its certificate")
		return
	}
	if s.gitDataPort == 0 {
		writeError(w, http.StatusServiceUnavailable, CodeUnavailable, "data plane requires an explicit --git-port for the Git data listener")
		return
	}
	if req.HTTPS == nil && s.tn == nil {
		writeError(w, 400, CodeBadRequest, "standalone plane requires HTTPS")
		return
	}
	if req.HTTPS == nil && !s.running(w, r.Context()) {
		return
	}
	created, err := s.startDataPlane(req, model, mcp)
	if err != nil {
		writeAPIError(w, err)
		return
	}
	status := http.StatusOK
	if created {
		status = http.StatusCreated
	}
	writeJSON(w, status, req)
}

// planeHandler serves the data plane's current routes, so a coordinator that starts the data
// plane again (after a restart, with factory-net still running) can point it at its model proxy
// without dropping the listener or a grant.
type planeHandler struct{ h atomic.Pointer[http.Handler] }

func (p *planeHandler) set(h http.Handler) { p.h.Store(&h) }

func (p *planeHandler) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	(*p.h.Load()).ServeHTTP(w, r)
}

// Caller holds s.mu.
func (s *Server) dataPlaneRoutes(model *target, mcp relay.Upstream) http.Handler {
	grant := s.dataGrantFor
	if s.tn == nil {
		grant = func(r *http.Request) context.Context {
			ctx, _ := r.Context().Value(verifiedGrant{}).(context.Context)
			return ctx
		}
	}
	return relay.DataPlane(
		relay.Upstream{Origin: model.origin, Socket: model.unix},
		relay.Upstream{Origin: &url.URL{Scheme: "http", Host: net.JoinHostPort("127.0.0.1", strconv.Itoa(s.gitDataPort))}},
		mcp,
		grant,
	)
}

// startDataPlane opens the data plane, or reconciles the one already open: the data plane is the
// coordinator's, and a coordinator that restarted while factory-net kept running asks for it
// again (P2-R2a H3). On the same port its model target is replaced in place; on another port the
// new one is bound before the old one closes. Either way the grants stay, on their own deadlines,
// for the workers whose leases outlived the restart. Its MCP target is replaced the same way: a
// restarted coordinator's gateway has a new front. It reports whether it opened a new one.
func (s *Server) startDataPlane(req DataPlaneRequest, model *target, mcp relay.Upstream) (bool, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.revocationLoadErr != nil {
		return false, &apiError{http.StatusServiceUnavailable, CodeUnavailable, "data-plane revocations are unavailable"}
	}
	if s.closing {
		return false, &apiError{http.StatusConflict, CodeConflict, "server is closing"}
	}
	if req.HTTPS != nil && s.tn != nil {
		return false, &apiError{400, CodeBadRequest, "configure HTTPS on the standalone git-proxy"}
	}
	routes := s.dataPlaneRoutes(model, mcp)
	old := s.dataPlane
	if old != nil && old.https != nil && (req.HTTPS == nil || *req.HTTPS != *old.https) {
		return false, &apiError{409, CodeConflict, "stop HTTPS before changing listener identity"}
	}
	if req.HTTPS != nil {
		routes = s.httpsAdmission(*req.HTTPS, routes)
	}
	if old != nil && old.owner != req.Owner {
		return false, &apiError{http.StatusConflict, CodeConflict, "the data plane belongs to another coordinator"}
	}
	if old != nil && old.info.Port == req.Port {
		old.plane.set(routes)
		old.info.Target = req.ModelTarget
		s.logf("data plane: tailnet port %d kept, model and MCP targets replaced", req.Port)
		return false, nil
	}
	if s.exposed[req.Port] != nil {
		return false, &apiError{http.StatusConflict, CodeConflict, "data-plane port is exposed already"}
	}
	var ln net.Listener
	var err error
	if req.HTTPS != nil {
		ln, err = req.HTTPS.listen(req.Port)
	} else {
		ln, err = s.tn.Listen(":" + strconv.Itoa(req.Port))
	}
	if err != nil {
		return false, &apiError{http.StatusConflict, CodeConflict, "could not bind data-plane port: " + err.Error()}
	}
	plane := &planeHandler{}
	plane.set(routes)
	e := &exposure{https: req.HTTPS,
		info: Exposure{Port: req.Port, Target: req.ModelTarget},
		ln:   ln,
		srv: &http.Server{
			Handler:                      plane,
			IdleTimeout:                  time.Minute,
			MaxHeaderBytes:               64 << 10,
			DisableGeneralOptionsHandler: true,
			ReadHeaderTimeout:            10 * time.Second,
			ErrorLog:                     log.New(io.Discard, "", 0),
		},
		plane: plane,
		owner: req.Owner,
	}
	if req.HTTPS != nil {
		generation, err := req.HTTPS.generation()
		if err != nil {
			ln.Close()
			return false, &apiError{503, CodeUnavailable, "could not verify coordinator generation"}
		}
		e.generation = generation
		go func() {
			// This response never carries application data. An EOF or an unexpected
			// byte means the owner generation ended.
			var one [1]byte
			generation.Read(one[:])
			s.stopPlaneIf(e)
		}()
	}
	s.dataPlane = e
	go func() {
		if err := e.srv.Serve(ln); err != nil && !errors.Is(err, http.ErrServerClosed) {
			s.logf("data-plane listener stopped: %v", err)
			if err := s.stopPlaneIf(e); err != nil {
				s.logf("stop failed listener: %v", err)
			}
		}
	}()
	if old != nil {
		if old.generation != nil {
			old.generation.Close()
		}
		_ = old.srv.Close()
		_ = old.ln.Close()
		s.logf("data plane: moved from tailnet port %d to %d", old.info.Port, req.Port)
		return false, nil
	}
	return true, nil
}

func (s *Server) tailnetPeer(r *http.Request) *apitype.WhoIsResponse {
	ctx, cancel := context.WithTimeout(r.Context(), s.dialTimeout)
	defer cancel()
	who, err := s.tn.WhoIs(ctx, r.RemoteAddr)
	if err != nil || who == nil || who.Node == nil || who.Node.StableID == "" {
		return nil
	}
	return who
}

func hasRole(who *apitype.WhoIsResponse, role string) bool {
	for _, raw := range who.CapMap[factoryCapability] {
		var grant struct {
			Role  string   `json:"role"`
			Pools []string `json:"pools"`
			Tags  []string `json:"tags"`
		}
		if json.Unmarshal([]byte(raw), &grant) == nil && grant.Role == role {
			return true
		}
	}
	return false
}

func (s *Server) stopDataPlane() error { return s.stopPlaneIf(nil) }

func (s *Server) stopPlaneIf(expected *exposure) error {
	s.mu.Lock()
	e := s.dataPlane
	if expected != nil && e != expected {
		s.mu.Unlock()
		return nil
	}
	if e == nil {
		s.mu.Unlock()
		return &apiError{http.StatusNotFound, CodeNotFound, "data plane is not active"}
	}
	if e.generation != nil {
		e.generation.Close()
	}
	_ = e.srv.Close()
	_ = e.ln.Close()
	s.dataPlane = nil
	for _, g := range s.grants {
		s.removeDataGrant(g)
	}
	persist := !s.closing
	s.mu.Unlock()
	if persist {
		if err := s.saveGrantRevocations(); err != nil {
			s.logf("save data-plane revocations: %v", err)
			return &apiError{http.StatusServiceUnavailable, CodeUnavailable, "could not persist data-plane revocations"}
		}
	}
	return nil
}

func (s *Server) handleStopDataPlane(w http.ResponseWriter, r *http.Request) {
	var req struct {
		MembershipSocket string `json:"membershipSocket"`
	}
	if !readDataJSON(w, r, &req, true) {
		return
	}
	var expected *exposure
	if req.MembershipSocket != "" {
		s.mu.Lock()
		expected = s.dataPlane
		matches := expected != nil && expected.https != nil && expected.https.MembershipSocket == req.MembershipSocket
		s.mu.Unlock()
		if !matches {
			w.WriteHeader(http.StatusNoContent)
			return
		}
	}
	if err := s.stopPlaneIf(expected); err != nil {
		writeAPIError(w, err)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}
