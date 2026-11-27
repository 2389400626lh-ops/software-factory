package api

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"log"
	"net"
	"net/http"
	"net/url"
	"strconv"
	"time"

	"github.com/agentrail-co/software-factory/go/factory-net/internal/relay"
)

const factoryCapability = "agentrail.dev/cap/factory"

// DataPlaneRequest opens a separate tailnet port for the worker relay.
type DataPlaneRequest struct {
	Port        int    `json:"port"`
	ModelTarget string `json:"modelTarget"`
}

func (s *Server) handleDataPlane(w http.ResponseWriter, r *http.Request) {
	var req DataPlaneRequest
	if !readDataJSON(w, r, &req) {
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
	if s.gitDataPort == 0 {
		writeError(w, http.StatusServiceUnavailable, CodeUnavailable, "data plane requires an explicit --git-port for the Git data listener")
		return
	}
	if !s.running(w, r.Context()) {
		return
	}
	if err := s.startDataPlane(req, model); err != nil {
		writeAPIError(w, err)
		return
	}
	writeJSON(w, http.StatusCreated, req)
}

func (s *Server) startDataPlane(req DataPlaneRequest, model *target) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.revocationLoadErr != nil {
		return &apiError{http.StatusServiceUnavailable, CodeUnavailable, "data-plane revocations are unavailable"}
	}
	if s.closing || s.dataPlane != nil || s.exposed[req.Port] != nil {
		return &apiError{http.StatusConflict, CodeConflict, "data plane is already active, port is in use, or server is closing"}
	}
	ln, err := s.tn.Listen(":" + strconv.Itoa(req.Port))
	if err != nil {
		return &apiError{http.StatusConflict, CodeConflict, "could not bind data-plane tailnet port: " + err.Error()}
	}
	h := relay.DataPlane(
		relay.Upstream{Origin: model.origin, Socket: model.unix},
		relay.Upstream{Origin: &url.URL{Scheme: "http", Host: net.JoinHostPort("127.0.0.1", strconv.Itoa(s.gitDataPort))}},
		s.dataGrantFor,
	)
	e := &exposure{
		info: Exposure{Port: req.Port},
		ln:   ln,
		srv:  &http.Server{Handler: h, ReadHeaderTimeout: 10 * time.Second, ErrorLog: log.New(io.Discard, "", 0)},
	}
	s.dataPlane = e
	go func() {
		if err := e.srv.Serve(ln); err != nil && !errors.Is(err, http.ErrServerClosed) {
			s.logf("data-plane listener stopped: %v", err)
		}
	}()
	return nil
}

func (s *Server) workerPeerID(r *http.Request) string {
	ctx, cancel := context.WithTimeout(r.Context(), s.dialTimeout)
	defer cancel()
	who, err := s.tn.WhoIs(ctx, r.RemoteAddr)
	if err != nil || who == nil || who.Node == nil || who.Node.StableID == "" {
		return ""
	}
	for _, raw := range who.CapMap[factoryCapability] {
		var grant struct {
			Role  string   `json:"role"`
			Pools []string `json:"pools"`
			Tags  []string `json:"tags"`
		}
		if json.Unmarshal([]byte(raw), &grant) == nil && grant.Role == "worker" {
			return string(who.Node.StableID)
		}
	}
	return ""
}

func (s *Server) stopDataPlane() error {
	s.mu.Lock()
	defer s.mu.Unlock()
	e := s.dataPlane
	if e == nil {
		return &apiError{http.StatusNotFound, CodeNotFound, "data plane is not active"}
	}
	_ = e.srv.Close()
	_ = e.ln.Close()
	s.dataPlane = nil
	for _, g := range s.grants {
		s.removeDataGrant(g)
	}
	if !s.closing {
		if err := s.saveGrantRevocations(); err != nil {
			s.logf("save data-plane revocations: %v", err)
			return &apiError{http.StatusServiceUnavailable, CodeUnavailable, "could not persist data-plane revocations"}
		}
	}
	return nil
}

func (s *Server) handleStopDataPlane(w http.ResponseWriter, _ *http.Request) {
	if err := s.stopDataPlane(); err != nil {
		writeAPIError(w, err)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}
