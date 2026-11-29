package api

import (
	"encoding/json"
	"errors"
	"io"
	"os"
	"path/filepath"
	"time"
)

const (
	// Legacy DELETEs carry only an ID. Hold unknown IDs for the default lease
	// cap (six hours) plus the coordinator's ten-minute slack.
	unknownGrantRevocationTTL = 6*time.Hour + 10*time.Minute
	maxUnknownRevocationTTL   = 7 * 24 * time.Hour
	maxGrantRevocations       = 4096
	maxGrantRevocationBytes   = maxGrantRevocations * 300
)

type grantRevocation struct {
	cap   int64
	timer *time.Timer
}

// Caller holds s.mu and has reserved space for the ID.
func (s *Server) rememberRevokedGrant(id string, cap int64) bool {
	delay := time.Until(time.UnixMilli(cap))
	if delay <= 0 {
		return false
	}
	if previous := s.revokedGrants[id]; previous != nil {
		if previous.cap >= cap {
			return false
		}
		previous.timer.Stop()
	}
	revoked := &grantRevocation{cap: cap}
	s.revokedGrants[id] = revoked
	revoked.timer = time.AfterFunc(delay, func() {
		s.mu.Lock()
		defer s.mu.Unlock()
		if s.revokedGrants[id] == revoked {
			delete(s.revokedGrants, id)
		}
	})
	return true
}

// Caller holds s.mu.
func (s *Server) loadGrantRevocations(dir string) error {
	s.revocationPath = filepath.Join(dir, "data-grant-revocations.json")
	f, err := os.Open(s.revocationPath)
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	defer f.Close()
	body, err := io.ReadAll(io.LimitReader(f, maxGrantRevocationBytes+1))
	if err != nil {
		return err
	}
	var caps map[string]int64
	if len(body) > maxGrantRevocationBytes || json.Unmarshal(body, &caps) != nil || caps == nil || len(caps) > maxGrantRevocations {
		return errors.New("invalid data-plane revocation file")
	}
	for id, cap := range caps {
		if !validGrantID(id) || cap <= 0 {
			return errors.New("invalid entry in data-plane revocation file")
		}
	}
	for id, cap := range caps {
		s.rememberRevokedGrant(id, cap)
	}
	return nil
}

// Take the persistence lock before copying the current state so a waiting
// writer cannot replace a newer snapshot with an older one.
func (s *Server) saveGrantRevocations() error {
	if s.revocationPath == "" {
		return nil
	}
	s.revocationWriteMu.Lock()
	defer s.revocationWriteMu.Unlock()
	s.mu.Lock()
	caps := make(map[string]int64, len(s.revokedGrants))
	now := time.Now().UnixMilli()
	// A device grant belongs to this TLS verifier generation. Persist its cap as a
	// restart tombstone before admission, including across an unclean shutdown.
	for id, g := range s.grants {
		if g.device != nil && g.maxExpiresAt > now {
			caps[id] = g.maxExpiresAt
		}
	}
	for id, revoked := range s.revokedGrants {
		if revoked.cap > now {
			caps[id] = revoked.cap
		}
	}
	s.mu.Unlock()
	return s.writeGrantRevocations(s.revocationPath, caps)
}

// Commit an owner-only file containing only IDs and caps before acknowledging a revoke.
func writeGrantRevocations(path string, caps map[string]int64) error {
	dir := filepath.Dir(path)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return err
	}
	f, err := os.CreateTemp(dir, ".data-grant-revocations-*")
	if err != nil {
		return err
	}
	defer os.Remove(f.Name())
	err = json.NewEncoder(f).Encode(caps)
	if err == nil {
		err = f.Sync()
	}
	if err = errors.Join(err, f.Close()); err != nil {
		return err
	}
	if err := os.Rename(f.Name(), path); err != nil {
		return err
	}
	d, err := os.Open(dir)
	if err != nil {
		return err
	}
	defer d.Close()
	return d.Sync()
}
