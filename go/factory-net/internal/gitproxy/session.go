// Package gitproxy serves smart HTTP remotes whose authority is limited to one
// repository and an exact set of writable refs. Only the Unix API creates them.
package gitproxy

import (
	"context"
	"crypto/rand"
	"crypto/subtle"
	"encoding/base64"
	"errors"
	"fmt"
	"net/netip"
	"net/url"
	"regexp"
	"slices"
	"strings"
	"sync"
	"time"
	"unicode/utf8"
)

var (
	ErrInvalid  = errors.New("invalid session scope, upstream, credential or expiry")
	ErrMissing  = errors.New("git session not found or expired")
	ErrConflict = errors.New("this stage attempt already has a different git session")
	ErrDocker   = errors.New("docker bridge gateway unavailable")
)

type Stage struct {
	ID        string `json:"id"`
	Attempt   int    `json:"attempt"`
	Iteration int    `json:"iteration,omitempty"`
	Branch    string `json:"branch,omitempty"`
}
type Credential struct {
	Token     string `json:"token"`
	ExpiresAt int64  `json:"expiresAt"`
}
type Request struct {
	RunID      string     `json:"runId"`
	Stage      Stage      `json:"stage"`
	Repo       string     `json:"repo"`
	Upstream   string     `json:"upstream"`
	PushRefs   []string   `json:"pushRefs"`
	ExpiresAt  int64      `json:"expiresAt"`
	Reach      string     `json:"reach"`
	Credential Credential `json:"credential"`
}
type Remote struct {
	ID        string `json:"id"`
	RemoteURL string `json:"remoteUrl"`
	ExpiresAt int64  `json:"expiresAt"`
}
type Push struct {
	Ref      string `json:"ref"`
	OldSHA   string `json:"oldSha"`
	NewSHA   string `json:"newSha"`
	At       int64  `json:"at"`
	Accepted bool   `json:"accepted"`
	Reason   string `json:"reason,omitempty"`
}

type attempt struct {
	run   string
	stage Stage
}

// Scope is immutable. The credential and records are accessed under the
// registry lock. Canceling ctx also interrupts in-flight upstream requests.
type session struct {
	// Serialize pushes for this session so evidence follows upstream update order.
	receiveMu     sync.Mutex
	ctx           context.Context
	cancel        context.CancelFunc
	upstream      string
	refs          []string
	reach         string
	secret        string
	remote        Remote
	credential    Credential
	pushes        []Push
	dropped       uint64
	lastDroppedAt int64
}
type registry struct {
	mu       sync.Mutex
	sessions map[string]*session
	attempts map[attempt]*session
}

var component = regexp.MustCompile(`^[A-Za-z0-9_-][A-Za-z0-9._-]*$`)

func validRef(ref string) bool {
	if !utf8.ValidString(ref) || !strings.HasPrefix(ref, "refs/") || len(ref) > 1024 || strings.ContainsAny(ref, " ~^:?*[\\") || strings.Contains(ref, "..") || strings.Contains(ref, "@{") || strings.HasSuffix(ref, ".") {
		return false
	}
	for _, c := range []byte(ref) {
		if c < 0x21 || c == 0x7f {
			return false
		}
	}
	for _, p := range strings.Split(ref, "/") {
		if p == "" || p[0] == '.' || strings.HasSuffix(p, ".lock") {
			return false
		}
	}
	return true
}

func validCredential(c Credential) bool {
	return c.Token != "" && len(c.Token) <= 8192 && !strings.ContainsAny(c.Token, "\r\n\x00") && c.ExpiresAt > time.Now().UnixMilli()
}

func validRequest(r Request) bool {
	owner, repo, ok := strings.Cut(r.Repo, "/")
	if !ok || !component.MatchString(owner) || !component.MatchString(repo) || !component.MatchString(r.RunID) || !component.MatchString(r.Stage.ID) || r.Stage.Attempt < 1 || r.Stage.Iteration < 0 ||
		r.ExpiresAt <= time.Now().UnixMilli() || !validCredential(r.Credential) || (r.Reach != "docker" && r.Reach != "loopback") {
		return false
	}
	u, err := url.Parse(r.Upstream)
	if err != nil || u.Hostname() == "" || u.User != nil || u.RawPath != "" || u.RawQuery != "" || u.ForceQuery || u.Fragment != "" || (u.Path != "/"+r.Repo+".git" && u.Path != "/"+r.Repo) {
		return false
	}
	ip, _ := netip.ParseAddr(u.Hostname())
	if u.Scheme != "https" && !(u.Scheme == "http" && ip.IsLoopback()) {
		return false
	}
	for _, ref := range r.PushRefs {
		if !validRef(ref) || !strings.HasPrefix(ref, "refs/heads/factory/"+r.RunID+"/") {
			return false
		}
	}
	return true
}

func randomKey(n int) string {
	b := make([]byte, n)
	rand.Read(b)
	return base64.RawURLEncoding.EncodeToString(b)
}

func (p *Proxy) Open(r Request) (Remote, error) {
	if !validRequest(r) {
		return Remote{}, ErrInvalid
	}
	addr, err := p.address(r.Reach)
	if err != nil {
		return Remote{}, err
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.ctx.Err() != nil {
		return Remote{}, ErrMissing
	}
	key := attempt{r.RunID, r.Stage}
	refs := slices.Clone(r.PushRefs)
	slices.Sort(refs)
	refs = slices.Compact(refs)
	if s := p.attempts[key]; s != nil && s.ctx.Err() == nil {
		if s.upstream != r.Upstream || s.reach != r.Reach || !slices.Equal(s.refs, refs) || s.remote.ExpiresAt != r.ExpiresAt {
			return Remote{}, ErrConflict
		}
		if r.Credential.ExpiresAt >= s.credential.ExpiresAt {
			s.credential = r.Credential
		}
		return s.remote, nil
	}
	id, secret := randomKey(16), randomKey(32)
	ctx, cancel := context.WithDeadline(p.ctx, time.UnixMilli(r.ExpiresAt))
	remote := Remote{id, "http://" + addr + "/" + id + "/" + secret, r.ExpiresAt}
	s := &session{ctx: ctx, cancel: cancel, upstream: r.Upstream, refs: refs, reach: r.Reach, secret: secret, remote: remote, credential: r.Credential}
	p.sessions[id], p.attempts[key] = s, s
	// Keep expired sessions' evidence on the socket until explicitly deleted
	// or for one hour after expiration. Drop all capabilities immediately.
	context.AfterFunc(ctx, func() {
		p.mu.Lock()
		defer p.mu.Unlock()
		s.credential = Credential{}
		s.secret = ""
		s.remote.RemoteURL = ""
		if p.attempts[key] == s {
			delete(p.attempts, key)
		}
		if p.ctx.Err() == nil && p.sessions[id] == s {
			time.AfterFunc(time.Hour, func() { p.mu.Lock(); delete(p.sessions, id); p.mu.Unlock() })
		}
	})
	return remote, nil
}

func (p *Proxy) Update(id string, c Credential) error {
	if !validCredential(c) {
		return ErrInvalid
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	s := p.sessions[id]
	if s == nil || s.ctx.Err() != nil {
		return ErrMissing
	}
	s.credential = c
	return nil
}

// Keep one extra summary when the detailed evidence budget is exhausted.
// validRef and oid bound field lengths; clone fields so short values do not
// retain the entire 64 KiB packet (including its capability list).
const maxPushRecords = 256

func (s *session) record(updates []Push) {
	for _, entry := range updates {
		if len(s.pushes) >= maxPushRecords {
			s.dropped++
			s.lastDroppedAt = entry.At
			continue
		}
		entry.Ref = strings.Clone(entry.Ref)
		entry.OldSHA = strings.Clone(entry.OldSHA)
		entry.NewSHA = strings.Clone(entry.NewSHA)
		s.pushes = append(s.pushes, entry)
	}
}

func (p *Proxy) Pushes(id string) ([]Push, error) {
	p.mu.Lock()
	defer p.mu.Unlock()
	s := p.sessions[id]
	if s == nil {
		return nil, ErrMissing
	}
	records := append([]Push{}, s.pushes...)
	if s.dropped > 0 {
		records = append(records, Push{Ref: "[omitted]", At: s.lastDroppedAt, Reason: fmt.Sprintf("record_limit: %d updates omitted", s.dropped)})
	}
	return records, nil
}

func (p *Proxy) Revoke(id string) {
	p.mu.Lock()
	defer p.mu.Unlock()
	if s := p.sessions[id]; s != nil {
		delete(p.sessions, id)
		s.cancel()
	}
}

func (p *Proxy) authenticate(id, secret string, bridge bool) *session {
	p.mu.Lock()
	defer p.mu.Unlock()
	s := p.sessions[id]
	if s == nil || s.ctx.Err() != nil || time.Now().UnixMilli() >= s.remote.ExpiresAt || (bridge && s.reach != "docker") || subtle.ConstantTimeCompare([]byte(s.secret), []byte(secret)) != 1 || !validCredential(s.credential) {
		return nil
	}
	return s
}
