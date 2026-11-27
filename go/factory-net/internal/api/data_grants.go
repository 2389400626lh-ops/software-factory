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
	ID           string `json:"id"`
	PeerID       string `json:"peerId"`
	ExpiresAt    int64  `json:"expiresAt"`
	MaxExpiresAt int64  `json:"maxExpiresAt,omitempty"`
	GitSessionID string `json:"gitSessionId,omitempty"`
	ModelToken   string `json:"modelToken,omitempty"`
}

type dataGrantKey struct {
	peer string
	kind string
	hash [sha256.Size]byte
}

type dataGrant struct {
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

func (q dataGrantRequest) keys() ([]dataGrantKey, bool) {
	if !validGrantID(q.ID) || !grantID.MatchString(q.PeerID) ||
		(q.ModelToken == "" && q.GitSessionID == "") {
		return nil, false
	}
	keys := make([]dataGrantKey, 0, 2)
	if q.GitSessionID != "" {
		if !gitproxy.ValidSessionID(q.GitSessionID) {
			return nil, false
		}
		keys = append(keys, dataKey(q.PeerID, "git", q.GitSessionID))
	}
	if q.ModelToken != "" {
		if len(q.ModelToken) > 8192 || strings.ContainsAny(q.ModelToken, ", \t\r\n\x00") {
			return nil, false
		}
		keys = append(keys, dataKey(q.PeerID, "model", q.ModelToken))
	}
	return keys, true
}

func (s *Server) handleInstallDataGrant(w http.ResponseWriter, r *http.Request) {
	var q dataGrantRequest
	if !readDataJSON(w, r, &q) {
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
	g := &dataGrant{id: q.ID, keys: keys, expiresAt: q.ExpiresAt, maxExpiresAt: q.MaxExpiresAt, deadline: now.Add(delay), ctx: ctx, cancel: cancel}
	s.grants[q.ID] = g
	for _, k := range keys {
		s.grantKeys[k] = g
	}
	g.timer = time.AfterFunc(time.Until(g.deadline), func() {
		s.mu.Lock()
		defer s.mu.Unlock()
		if s.grants[g.id] == g && !g.live(time.Now()) {
			s.expireDataGrant(g)
		}
	})
	w.WriteHeader(http.StatusNoContent)
}

func (s *Server) handleRenewDataGrant(w http.ResponseWriter, r *http.Request) {
	var q struct {
		ExpiresAt int64 `json:"expiresAt"`
	}
	if !readDataJSON(w, r, &q) {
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
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closing || s.revocationLoadErr != nil {
		writeError(w, http.StatusServiceUnavailable, CodeUnavailable, "data-plane revocations are unavailable")
		return
	}
	if g := s.grants[id]; g != nil {
		s.removeDataGrant(g)
	} else if s.revokedGrants[id] == nil {
		if len(s.grants)+len(s.revokedGrants) >= maxGrantRevocations {
			writeError(w, http.StatusServiceUnavailable, CodeUnavailable, "data-plane revocation capacity reached")
			return
		}
		s.rememberRevokedGrant(id, time.Now().Add(unknownGrantRevocationTTL).UnixMilli())
	}
	if err := s.saveGrantRevocations(); err != nil {
		s.logf("save data-plane revocations: %v", err)
		writeError(w, http.StatusServiceUnavailable, CodeUnavailable, "could not persist data-plane revocation")
		return
	}
	w.WriteHeader(http.StatusNoContent)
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

// Caller holds s.mu.
func (s *Server) expireDataGrant(g *dataGrant) {
	if s.removeDataGrant(g) {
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
	peer := s.workerPeerID(r)
	if peer == "" {
		return nil
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	g := s.grantKeys[dataKey(peer, kind, value)]
	if g == nil || s.closing {
		return nil
	}
	if !g.live(time.Now()) {
		s.expireDataGrant(g)
		return nil
	}
	return g.ctx
}

func (g *dataGrant) live(now time.Time) bool {
	return now.UnixMilli() < g.expiresAt && now.Before(g.deadline)
}

func requestCapability(r *http.Request) (string, string) {
	if path, ok := strings.CutPrefix(r.URL.EscapedPath(), "/git/"); ok {
		id, _, _ := strings.Cut(path, "/")
		return "git", id
	}
	keys, auth := r.Header.Values("X-Api-Key"), r.Header.Values("Authorization")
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

func readDataJSON(w http.ResponseWriter, r *http.Request, target any) bool {
	dec := json.NewDecoder(http.MaxBytesReader(w, r.Body, 64<<10))
	dec.DisallowUnknownFields()
	if dec.Decode(target) != nil || !errors.Is(dec.Decode(new(any)), io.EOF) {
		writeError(w, http.StatusBadRequest, CodeBadRequest, "invalid data-plane request")
		return false
	}
	return true
}
