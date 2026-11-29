package api

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"regexp"
	"strings"
	"time"

	"github.com/agentrail-co/software-factory/go/factory-net/internal/gitproxy"
)

type dataGrantRequest struct {
	MCPClient    bool    `json:"mcpClient,omitempty"`
	Device       *Device `json:"device,omitempty"`
	ID           string  `json:"id"`
	PeerID       string  `json:"peerId"`
	ExpiresAt    int64   `json:"expiresAt"`
	MaxExpiresAt int64   `json:"maxExpiresAt,omitempty"`
	GitSessionID string  `json:"gitSessionId,omitempty"`
	ModelToken   string  `json:"modelToken,omitempty"`
	// McpToken is the lease's MCP run token (P2-F48): the bearer the worker host adds to /mcp
	// outside the sandbox. The grant forwards /mcp only with exactly this bearer.
	McpToken string `json:"mcpToken,omitempty"`
}

type dataGrantKey struct {
	peer string
	kind string
	hash [sha256.Size]byte
}

type dataGrant struct {
	pending      bool
	mcpClient    bool
	device       *Device
	streams      int
	id           string
	keys         []dataGrantKey
	expiresAt    int64
	maxExpiresAt int64
	deadline     time.Time
	ctx          context.Context
	cancel       context.CancelFunc
	timer        *time.Timer
}

var grantID = regexp.MustCompile(`^[A-Za-z0-9_.:-]{1,256}$`)

func validGrantID(id string) bool {
	return id != "." && id != ".." && grantID.MatchString(id)
}

func dataKey(peer, kind, value string) dataGrantKey {
	return dataGrantKey{peer: peer, kind: kind, hash: sha256.Sum256([]byte(value))}
}

// bearerValue is a token a grant may name: what a header can carry without ambiguity.
func bearerValue(token string) bool {
	return len(token) <= 8192 && !strings.ContainsAny(token, ", \t\r\n\x00")
}

func (q dataGrantRequest) keys() ([]dataGrantKey, bool) {
	if q.MCPClient && (q.GitSessionID == "" || q.ModelToken != "" || q.McpToken != "") {
		return nil, false
	}
	if q.Device != nil && (!nodeName.MatchString(q.Device.Node) || !fingerprint.MatchString(q.Device.Key) || q.PeerID != q.Device.Key) {
		return nil, false
	}
	if !validGrantID(q.ID) || !grantID.MatchString(q.PeerID) ||
		(q.ModelToken == "" && q.GitSessionID == "" && q.McpToken == "") {
		return nil, false
	}
	keys := make([]dataGrantKey, 0, 3)
	if q.GitSessionID != "" {
		if !gitproxy.ValidSessionID(q.GitSessionID) {
			return nil, false
		}
		keys = append(keys, dataKey(q.PeerID, "git", q.GitSessionID))
	}
	if q.ModelToken != "" {
		if !bearerValue(q.ModelToken) {
			return nil, false
		}
		keys = append(keys, dataKey(q.PeerID, "model", q.ModelToken))
	}
	if q.McpToken != "" {
		if !bearerValue(q.McpToken) {
			return nil, false
		}
		keys = append(keys, dataKey(q.PeerID, "mcp", q.McpToken))
	}
	return keys, true
}

func (s *Server) handleInstallDataGrant(w http.ResponseWriter, r *http.Request) {
	var q dataGrantRequest
	if !readDataJSON(w, r, &q, false) {
		return
	}
	keys, valid := q.keys()
	if !valid {
		writeError(w, http.StatusBadRequest, CodeBadRequest, "invalid data-plane grant")
		return
	}

	s.mu.Lock()
	defer s.mu.Unlock()
	if s.dataPlane == nil || s.closing {
		writeError(w, http.StatusServiceUnavailable, CodeUnavailable, "data plane is not active")
		return
	}
	if (q.Device != nil) != (s.dataPlane.https != nil) {
		writeError(w, 400, CodeBadRequest, "grant transport mismatch")
		return
	}
	if s.revocationLoadErr != nil {
		writeError(w, http.StatusServiceUnavailable, CodeUnavailable, "data-plane revocations are unavailable")
		return
	}
	now := time.Now()
	if q.MaxExpiresAt == 0 {
		q.MaxExpiresAt = q.ExpiresAt
	}
	if q.MaxExpiresAt < q.ExpiresAt {
		writeError(w, http.StatusBadRequest, CodeBadRequest, "data-plane expiry exceeds grant cap")
		return
	}
	if s.revokedGrants[q.ID] != nil {
		writeError(w, http.StatusConflict, CodeConflict, "data-plane grant was revoked")
		return
	}
	delay := time.UnixMilli(q.ExpiresAt).Sub(now)
	if delay <= 0 {
		writeError(w, http.StatusBadRequest, CodeBadRequest, "data-plane expiry must be in the future")
		return
	}
	if s.grants[q.ID] != nil {
		writeError(w, http.StatusConflict, CodeConflict, "data-plane grant already exists")
		return
	}
	for _, k := range keys {
		if s.grantKeys[k] != nil {
			writeError(w, http.StatusConflict, CodeConflict, "data-plane access is already bound")
			return
		}
	}
	// Reserve space for every live grant's eventual revocation.
	if len(s.grants)+len(s.revokedGrants) >= maxGrantRevocations {
		writeError(w, http.StatusServiceUnavailable, CodeUnavailable, "data-plane revocation capacity reached")
		return
	}
	ctx, cancel := context.WithCancel(context.Background())
	g := &dataGrant{pending: q.Device != nil, mcpClient: q.MCPClient, device: q.Device, id: q.ID, keys: keys, expiresAt: q.ExpiresAt, maxExpiresAt: q.MaxExpiresAt, deadline: now.Add(delay), ctx: ctx, cancel: cancel}
	s.grants[q.ID] = g
	for _, k := range keys {
		s.grantKeys[k] = g
	}
	g.timer = time.AfterFunc(time.Until(g.deadline), func() { s.expireDataGrant(g) })
	if g.pending {
		s.mu.Unlock()
		err := s.saveGrantRevocations()
		s.mu.Lock()
		if err != nil {
			if s.grants[g.id] == g {
				s.removeDataGrant(g)
			}
			writeError(w, 503, CodeUnavailable, "could not persist HTTPS grant cap")
			return
		}
		g.pending = false
		if s.grants[g.id] != g || !g.live(time.Now()) {
			writeError(w, 409, CodeConflict, "grant expired or revoked during install")
			return
		}
	}
	w.WriteHeader(http.StatusNoContent)
}

func (s *Server) handleRenewDataGrant(w http.ResponseWriter, r *http.Request) {
	var q struct {
		ExpiresAt int64 `json:"expiresAt"`
	}
	if !readDataJSON(w, r, &q, false) {
		return
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	g := s.grants[r.PathValue("id")]
	now := time.Now()
	delay := time.UnixMilli(q.ExpiresAt).Sub(now)
	if g == nil || !g.live(now) || s.closing {
		writeError(w, http.StatusNotFound, CodeNotFound, "data-plane grant is missing or expired")
		return
	}
	if delay <= 0 {
		writeError(w, http.StatusBadRequest, CodeBadRequest, "data-plane expiry must be in the future")
		return
	}
	if q.ExpiresAt > g.maxExpiresAt {
		writeError(w, http.StatusBadRequest, CodeBadRequest, "data-plane expiry exceeds grant cap")
		return
	}
	if q.ExpiresAt > g.expiresAt {
		g.expiresAt = q.ExpiresAt
		g.deadline = now.Add(delay)
		g.timer.Reset(time.Until(g.deadline))
	}
	w.WriteHeader(http.StatusNoContent)
}

func (s *Server) handleRevokeDataGrant(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	if !validGrantID(id) {
		writeError(w, http.StatusBadRequest, CodeBadRequest, "invalid data-plane grant ID")
		return
	}
	var q struct {
		MaxExpiresAt int64 `json:"maxExpiresAt,omitempty"`
	}
	if !readDataJSON(w, r, &q, true) {
		return
	}
	if q.MaxExpiresAt < 0 {
		writeError(w, http.StatusBadRequest, CodeBadRequest, "invalid data-plane revocation cap")
		return
	}
	if err := s.revokeDataGrant(id, q.MaxExpiresAt); err != nil {
		writeAPIError(w, err)
		return
	}
	if err := s.saveGrantRevocations(); err != nil {
		s.logf("save data-plane revocations: %v", err)
		writeError(w, http.StatusServiceUnavailable, CodeUnavailable, "could not persist data-plane revocation")
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

func (s *Server) revokeDataGrant(id string, requestedCap int64) *apiError {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closing || s.revocationLoadErr != nil {
		return &apiError{http.StatusServiceUnavailable, CodeUnavailable, "data-plane revocations are unavailable"}
	}
	if g := s.grants[id]; g != nil {
		s.removeDataGrant(g)
		return nil
	}
	now := time.Now()
	cap := requestedCap
	if s.tn != nil || s.gitProxy == nil {
		cap = min(cap, now.Add(maxUnknownRevocationTTL).UnixMilli())
	}
	if requestedCap == 0 {
		// A bodyless retry of an existing revoke must leave its deadline alone.
		if s.revokedGrants[id] != nil {
			return nil
		}
		cap = now.Add(unknownGrantRevocationTTL).UnixMilli()
	}
	if cap <= now.UnixMilli() {
		return nil
	}
	if s.revokedGrants[id] == nil && len(s.grants)+len(s.revokedGrants) >= maxGrantRevocations {
		return &apiError{http.StatusServiceUnavailable, CodeUnavailable, "data-plane revocation capacity reached"}
	}
	s.rememberRevokedGrant(id, cap)
	return nil
}

// Caller holds s.mu.
func (s *Server) removeDataGrant(g *dataGrant) bool {
	delete(s.grants, g.id)
	for _, k := range g.keys {
		delete(s.grantKeys, k)
	}
	g.timer.Stop()
	g.cancel()
	return !s.closing && s.rememberRevokedGrant(g.id, g.maxExpiresAt)
}

func (s *Server) expireDataGrant(g *dataGrant) {
	s.mu.Lock()
	revoked := s.grants[g.id] == g && !g.live(time.Now()) && s.removeDataGrant(g)
	s.mu.Unlock()
	if revoked {
		if err := s.saveGrantRevocations(); err != nil {
			s.logf("save expired data-plane grant revocation: %v", err)
		}
	}
}

func (s *Server) dataGrantFor(r *http.Request) context.Context {
	kind, value := requestCapability(r)
	if value == "" {
		return nil
	}
	who := s.tailnetPeer(r)
	if who == nil {
		return nil
	}
	s.mu.Lock()
	g := s.grantKeys[dataKey(string(who.Node.StableID), kind, value)]
	if g == nil || g.device != nil || s.closing {
		s.mu.Unlock()
		return nil
	}
	role := "worker"
	if g.mcpClient {
		role = "mcp_client"
	}
	if !hasRole(who, role) {
		s.mu.Unlock()
		return nil
	}
	live := g.live(time.Now())
	s.mu.Unlock()
	if live {
		return g.ctx
	}
	s.expireDataGrant(g)
	return nil
}

func (g *dataGrant) live(now time.Time) bool {
	return !g.pending && now.UnixMilli() < g.expiresAt && now.Before(g.deadline)
}

func requestCapability(r *http.Request) (string, string) {
	if path, ok := strings.CutPrefix(r.URL.EscapedPath(), "/git/"); ok {
		id, _, _ := strings.Cut(path, "/")
		return "git", id
	}
	keys, auth := r.Header.Values("X-Api-Key"), r.Header.Values("Authorization")
	// The MCP lane takes its lease's run token as a bearer, and nothing else.
	if r.URL.EscapedPath() == "/mcp" {
		if len(keys) != 0 || len(auth) != 1 {
			return "", ""
		}
		fields := strings.Fields(auth[0])
		if len(fields) != 2 || !strings.EqualFold(fields[0], "bearer") {
			return "", ""
		}
		return "mcp", fields[1]
	}
	if len(keys) > 1 || len(auth) > 1 {
		return "", ""
	}
	key, bearer := r.Header.Get("X-Api-Key"), ""
	if len(auth) == 1 {
		fields := strings.Fields(auth[0])
		if len(fields) != 2 || !strings.EqualFold(fields[0], "bearer") {
			return "", ""
		}
		bearer = fields[1]
	}
	if key != "" && bearer != "" && key != bearer {
		return "", ""
	}
	if bearer != "" {
		key = bearer
	}
	return "model", key
}

func readDataJSON(w http.ResponseWriter, r *http.Request, target any, allowEmpty bool) bool {
	if allowEmpty && (r.Body == nil || r.Body == http.NoBody) {
		return true
	}
	dec := json.NewDecoder(http.MaxBytesReader(w, r.Body, 64<<10))
	dec.DisallowUnknownFields()
	err := dec.Decode(target)
	if allowEmpty && errors.Is(err, io.EOF) {
		return true
	}
	if err != nil || !errors.Is(dec.Decode(new(any)), io.EOF) {
		writeError(w, http.StatusBadRequest, CodeBadRequest, "invalid data-plane request")
		return false
	}
	return true
}
