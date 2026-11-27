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
	// DELETE carries only an ID. Hold unknown IDs for the longest lease
	// lifetime (six hours) plus the coordinator's ten-minute slack.
	unknownGrantRevocationTTL = 6*time.Hour + 10*time.Minute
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

// Caller holds s.mu. Commit an owner-only snapshot before acknowledging
// a revoke. The file contains only IDs and caps, never credentials.
func (s *Server) saveGrantRevocations() error {
	if s.revocationPath == "" {
		return nil
	}
	caps := make(map[string]int64, len(s.revokedGrants))
	now := time.Now().UnixMilli()
	for id, revoked := range s.revokedGrants {
		if revoked.cap > now {
			caps[id] = revoked.cap
		}
	}
	dir := filepath.Dir(s.revocationPath)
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
	if err := os.Rename(f.Name(), s.revocationPath); err != nil {
		return err
	}
	d, err := os.Open(dir)
	if err != nil {
		return err
	}
	defer d.Close()
	return d.Sync()
}
