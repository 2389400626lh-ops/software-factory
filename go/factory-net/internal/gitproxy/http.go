package gitproxy

import (
	"bufio"
	"bytes"
	"context"
	"encoding/base64"
	"errors"
	"io"
	"net/http"
	"strings"
	"time"
)

type service struct{ name, path, contentType string }

func route(r *http.Request, path string) (service, bool) {
	for _, name := range []string{"git-upload-pack", "git-receive-pack"} {
		if path == "info/refs" && r.Method == "GET" && r.URL.RawQuery == "service="+name {
			return service{name, "/info/refs?service=" + name, "application/x-" + name + "-advertisement"}, true
		}
		if path == name && r.Method == "POST" && r.URL.RawQuery == "" && r.Header.Get("Content-Type") == "application/x-"+name+"-request" {
			return service{name, "/" + name, "application/x-" + name + "-result"}, true
		}
	}
	return service{}, false
}

func (p *Proxy) serve(w http.ResponseWriter, r *http.Request, bridge bool) {
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("Referrer-Policy", "no-referrer")
	// Don't use a ServeMux here: its automatic path redirects echo the URL.
	parts := strings.SplitN(r.URL.EscapedPath(), "/", 4)
	if len(parts) != 4 {
		http.NotFound(w, r)
		return
	}
	s := p.authenticate(parts[1], parts[2], bridge)
	service, ok := route(r, parts[3])
	if s == nil || !ok {
		http.NotFound(w, r)
		return
	}
	if r.Method == "POST" && service.name == "git-receive-pack" {
		p.receive(w, r, s, service, parts[2])
		return
	}
	var body io.Reader
	if r.Method == "POST" {
		body = r.Body
		// Go's http.Transport flushes headers before reading a streaming POST body.
		// Enable full-duplex so writing an early upstream response does not close
		// r.Body while p.client is still copying it upstream.
		_ = http.NewResponseController(w).EnableFullDuplex()
	}
	res, c, done, err := p.forward(r, s, service, body, r.ContentLength)
	defer done()
	if err != nil {
		http.Error(w, "factory: git upstream unavailable", http.StatusBadGateway)
		return
	}
	defer res.Body.Close()
	w.Header().Set("Content-Type", service.contentType)
	// A forge error page/header may reflect Authorization. Only successful
	// Git media types cross the boundary. Guard even the streamed Git payload.
	if err := copyGit(w, res.Body, sensitive(c, parts[2])); err != nil {
		panic(http.ErrAbortHandler)
	}
}

func sensitive(c Credential, secret string) []string {
	return []string{c.Token, secret, base64.StdEncoding.EncodeToString([]byte("x-access-token:" + c.Token))}
}

// Keep an overlap across reads. Never write a partial match at a buffer edge.
func copyGit(w io.Writer, r io.Reader, secrets []string) error {
	overlap := 0
	for _, s := range secrets {
		overlap = max(overlap, len(s)-1)
	}
	buf := make([]byte, 32768+overlap)
	keep := 0
	for {
		n, err := r.Read(buf[keep:])
		data := buf[:keep+n]
		for _, s := range secrets {
			if bytes.Contains(data, []byte(s)) {
				return errors.New("sensitive upstream response")
			}
		}
		end := len(data)
		if err != io.EOF {
			end = max(0, end-overlap)
		}
		if _, werr := w.Write(data[:end]); werr != nil {
			return werr
		}
		if err == io.EOF {
			return nil
		}
		if err != nil {
			return err
		}
		keep = copy(buf, data[end:])
	}
}

func (p *Proxy) forward(r *http.Request, s *session, svc service, body io.Reader, length int64) (*http.Response, Credential, func(), error) {
	p.mu.Lock()
	c := s.credential
	live := s.live(time.Now())
	p.mu.Unlock()
	ctx, cancel := context.WithDeadline(r.Context(), time.UnixMilli(c.ExpiresAt))
	stop := context.AfterFunc(s.ctx, cancel)
	done := func() { stop(); cancel() }
	if !live || s.ctx.Err() != nil || !validCredential(c) {
		return nil, c, done, ErrMissing
	}
	req, err := http.NewRequestWithContext(ctx, r.Method, s.upstream+svc.path, body)
	if err != nil {
		return nil, c, done, err
	}
	if body != nil {
		req.ContentLength = length
		req.Header.Set("Content-Type", "application/x-"+svc.name+"-request")
	}
	if svc.name == "git-upload-pack" {
		if v := r.Header.Get("Git-Protocol"); v == "version=1" || v == "version=2" {
			req.Header.Set("Git-Protocol", v)
		}
		if r.Header.Get("Content-Encoding") == "gzip" && body != nil {
			req.Header.Set("Content-Encoding", "gzip")
		}
	}
	req.SetBasicAuth("x-access-token", c.Token)
	res, err := p.client.Do(req)
	if err != nil {
		return nil, c, done, err
	}
	if res.StatusCode != 200 || res.Header.Get("Content-Type") != svc.contentType || res.Header.Get("Content-Encoding") != "" {
		res.Body.Close()
		return nil, c, done, errors.New("git upstream unavailable")
	}
	return res, c, done, nil
}

func (p *Proxy) receive(w http.ResponseWriter, r *http.Request, s *session, svc service, secret string) {
	s.receiveMu.Lock()
	defer s.receiveMu.Unlock()
	p.mu.Lock()
	live, frozen := s.live(time.Now()), s.frozen
	p.mu.Unlock()
	if !live {
		http.NotFound(w, r)
		return
	}
	if len(r.Header.Values("Content-Encoding")) != 0 {
		if frozen {
			p.recordUnparsedPush(s, "frozen")
			http.Error(w, "factory: git session is frozen", http.StatusForbidden)
			return
		}
		p.recordUnparsedPush(s, "unsupported_encoding")
		http.Error(w, "factory: unsupported push encoding", 415)
		return
	}
	reader := bufio.NewReader(r.Body)
	u := readUpdates(reader, s.refs)
	w.Header().Set("Content-Type", svc.contentType)
	if len(u.updates) == 0 && u.reason == "" {
		// remote-curl probes with a flush-only POST before a chunked upload.
		w.WriteHeader(http.StatusOK)
		return
	}

	p.mu.Lock()
	secrets := sensitive(s.credential, secret)
	remaining := maxPushRecords - len(s.pushes)
	p.mu.Unlock()
	at := time.Now().UnixMilli()
	denied := false
	for i := range u.updates {
		entry := &u.updates[i]
		entry.At = at
		for _, value := range secrets {
			if value != "" && (strings.Contains(entry.Ref, value) || strings.Contains(entry.OldSHA, value) || strings.Contains(entry.NewSHA, value)) {
				// User-controlled audit fields are also visible through the socket.
				entry.Ref, entry.OldSHA, entry.NewSHA = "[redacted]", "", ""
				u.reason = "malformed"
			}
		}
		denied = denied || entry.Reason != ""
	}
	switch {
	case frozen:
		u.freeze()
	case len(u.updates) > remaining:
		u.reject("record_limit")
	case u.reason != "":
		u.reject(u.reason)
	case denied:
		u.reject("batch_refused")
	case !u.status:
		u.reason = "unsupported_option"
		u.reject(u.reason)
	default:
		select {
		case p.receiveSlots <- struct{}{}:
			p.forwardPack(r, s, svc, reader, &u)
			<-p.receiveSlots
		default:
			u.reject("busy")
		}
	}
	if len(u.updates) == 0 {
		p.recordUnparsedPush(s, u.reason)
	} else {
		p.mu.Lock()
		s.record(u.updates)
		if s.pushInFlight != nil {
			close(s.pushInFlight)
			s.pushInFlight = nil
		}
		p.mu.Unlock()
	}
	// A chunked Git client may still be sending its pack. Finish reading
	// before returning status so libcurl can deliver the Git refusal. The
	// server read deadline bounds this discard; none of it goes upstream.
	io.Copy(io.Discard, reader)
	w.Write(u.report())
}

// An unparseable request has no trustworthy ref or OIDs to publish.
func (p *Proxy) recordUnparsedPush(s *session, reason string) {
	p.mu.Lock()
	defer p.mu.Unlock()
	s.record([]Push{{Ref: "[unparsed]", Reason: reason, At: time.Now().UnixMilli()}})
}

func (p *Proxy) forwardPack(r *http.Request, s *session, svc service, reader io.Reader, u *updateList) {
	// Read the whole bounded pack before handing the forge a single byte.
	pack, err := io.ReadAll(io.LimitReader(reader, p.config.MaxPackBytes+1))
	if int64(len(pack)) > p.config.MaxPackBytes {
		u.reject("too_large")
		return
	}
	if err != nil || (len(pack) > 0 && !bytes.HasPrefix(pack, []byte("PACK"))) {
		u.reject("malformed")
		return
	}
	cmd := u.commands()
	body := io.MultiReader(bytes.NewReader(cmd), bytes.NewReader(pack))
	p.mu.Lock()
	if s.frozen {
		p.mu.Unlock()
		u.freeze()
		return
	}
	s.pushInFlight = make(chan struct{})
	p.mu.Unlock()
	res, _, done, err := p.forward(r, s, svc, body, int64(len(cmd))+int64(len(pack)))
	defer done()
	if err != nil {
		u.reject("upstream_error")
		return
	}
	defer res.Body.Close()
	if !u.readStatus(res.Body) {
		u.reject("upstream_error")
	}
}

// AllowsRelay validates the scoped git capability before opening the loopback hop.
func (p *Proxy) AllowsRelay(r *http.Request) bool {
	path, ok := strings.CutPrefix(r.URL.EscapedPath(), "/git/")
	if !ok {
		return false
	}
	parts := strings.SplitN(path, "/", 3)
	if len(parts) != 3 {
		return false
	}
	svc, ok := route(r, parts[2])
	if !ok {
		return false
	}
	s := p.authenticate(parts[0], parts[1], false)
	return s != nil && (svc.name != "git-receive-pack" || len(s.refs) > 0)
}
