package gitproxy

import (
	"bufio"
	"bytes"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"slices"
	"strings"
)

var errPacket = errors.New("invalid git packet")

// A nil payload is the flush packet. Delimiter, response-end and empty data
// packets have no meaning in the receive-pack command/status lists we accept.
func packet(r io.Reader) ([]byte, error) {
	var header [4]byte
	if _, err := io.ReadFull(r, header[:]); err != nil {
		return nil, err
	}
	var size [2]byte
	if _, err := hex.Decode(size[:], header[:]); err != nil {
		return nil, errPacket
	}
	n := int(size[0])<<8 | int(size[1])
	if n == 0 {
		return nil, nil
	}
	if n <= 4 || n > 65520 {
		return nil, errPacket
	}
	b := make([]byte, n-4)
	_, err := io.ReadFull(r, b)
	return b, err
}

func writePacket(b *bytes.Buffer, data string) {
	fmt.Fprintf(b, "%04x", len(data)+4)
	b.WriteString(data)
}

func oid(s string) bool {
	if len(s) != 40 && len(s) != 64 {
		return false
	}
	for _, c := range s {
		if !(c >= '0' && c <= '9' || c >= 'a' && c <= 'f') {
			return false
		}
	}
	return true
}

type updateList struct {
	shallow  []string
	updates  []Push
	caps     []string
	sideband bool
	status   bool
	reason   string
}

func readUpdates(r *bufio.Reader, refs []string) (u updateList) {
	seen := map[string]bool{}
	for n := 0; n < 1<<20 && len(u.updates) < 1024; {
		b, err := packet(r)
		if err != nil {
			break
		}
		if b == nil {
			return u
		}
		n += len(b) + 4
		line := strings.TrimSuffix(string(b), "\n")
		if boundary, ok := strings.CutPrefix(line, "shallow "); ok && oid(boundary) && len(u.updates) == 0 {
			u.shallow = append(u.shallow, boundary)
			continue
		}
		cmd, caps, hasCaps := strings.Cut(line, "\x00")
		parts := strings.Split(cmd, " ")
		if len(parts) != 3 || !oid(parts[0]) || !oid(parts[1]) || len(parts[0]) != len(parts[1]) || !validRef(parts[2]) {
			break
		}
		if hasCaps {
			if len(u.updates) != 0 {
				u.reason = "malformed"
			}
			for _, cap := range strings.Fields(caps) {
				switch cap {
				case "side-band-64k":
					u.sideband = true
				case "report-status", "report-status-v2":
					u.status = true
					u.caps = append(u.caps, cap)
				case "atomic", "ofs-delta", "quiet", "object-format=sha1", "object-format=sha256":
					u.caps = append(u.caps, cap)
				default:
					// agent= is informational. Never forward a client-supplied value.
					if !strings.HasPrefix(cap, "agent=") {
						u.reason = "unsupported_option"
					}
				}
			}
		}
		p := Push{OldSHA: parts[0], NewSHA: parts[1], Ref: parts[2]}
		switch {
		case strings.Trim(p.NewSHA, "0") == "":
			p.Reason = "delete_refused"
		case strings.HasPrefix(p.Ref, "refs/tags/"):
			p.Reason = "tag_refused"
		case !slices.Contains(refs, p.Ref):
			p.Reason = "ref_not_allowed"
		case seen[p.Ref]:
			p.Reason = "duplicate_ref"
		}
		seen[p.Ref] = true
		u.updates = append(u.updates, p)
	}
	u.reason = "malformed"
	return u
}

// Re-encode only validated commands and capabilities. The pack begins after
// our own flush, so the upstream and the policy always see the same ref list.
func (u *updateList) commands() []byte {
	var b bytes.Buffer
	for _, boundary := range u.shallow {
		writePacket(&b, "shallow "+boundary+"\n")
	}
	for i, p := range u.updates {
		line := p.OldSHA + " " + p.NewSHA + " " + p.Ref
		if i == 0 {
			line += "\x00" + strings.Join(u.caps, " ")
		}
		writePacket(&b, line)
	}
	b.WriteString("0000")
	return b.Bytes()
}

func (u *updateList) reject(reason string) {
	for i := range u.updates {
		if u.updates[i].Reason == "" {
			u.updates[i].Reason = reason
		}
	}
}

func (u *updateList) freeze() {
	u.reason = "frozen"
	for i := range u.updates {
		u.updates[i].Reason = "frozen"
	}
}

// We don't negotiate sideband with the upstream. Read its bounded status
// list and report only outcomes for the exact commands we sent. In particular
// HTTP 200 alone does not mean a ref was updated.
func (u *updateList) readStatus(r io.Reader) bool {
	r = io.LimitReader(r, 1<<20)
	b, err := packet(r)
	if err != nil || strings.TrimSuffix(string(b), "\n") != "unpack ok" {
		return false
	}
	status := make(map[string]bool, len(u.updates))
	commands := make(map[string]Push, len(u.updates))
	for _, update := range u.updates {
		commands[update.Ref] = update
	}
	v2 := slices.Contains(u.caps, "report-status-v2")
	var lastOK Push
	for {
		b, err = packet(r)
		if err != nil {
			return false
		}
		if b == nil {
			break
		}
		verb, rest, _ := strings.Cut(strings.TrimSuffix(string(b), "\n"), " ")
		ref, detail, hasDetail := strings.Cut(rest, " ")
		if verb == "option" && v2 && lastOK.Ref != "" {
			// A proc-receive hook may report a different ref or object. Only
			// attest an update that describes the exact command we authorized.
			switch ref {
			case "refname":
				if detail != lastOK.Ref {
					return false
				}
			case "old-oid":
				if detail != lastOK.OldSHA {
					return false
				}
			case "new-oid":
				if detail != lastOK.NewSHA {
					return false
				}
			case "forced-update":
				if hasDetail {
					return false
				}
			default:
				return false
			}
			continue
		}
		lastOK = Push{}
		if (verb != "ok" && verb != "ng") || (verb == "ok" && hasDetail) || (verb == "ng" && detail == "") {
			return false
		}
		if _, dup := status[ref]; dup {
			return false
		}
		cmd, known := commands[ref]
		if !known {
			return false
		}
		status[ref] = verb == "ok"
		if verb == "ok" {
			lastOK = cmd
		}
	}
	if len(status) != len(u.updates) {
		return false
	}
	for _, p := range u.updates {
		if _, ok := status[p.Ref]; !ok {
			return false
		}
	}
	for i, p := range u.updates {
		u.updates[i].Accepted = status[p.Ref]
		if !status[p.Ref] {
			u.updates[i].Reason = "upstream_refused"
		}
	}
	return true
}

func message(p Push) string {
	switch p.Reason {
	case "frozen":
		return "git session is frozen"
	case "ref_not_allowed":
		return p.Ref + " is not this run's branch"
	case "tag_refused":
		return "tags are not allowed"
	case "delete_refused":
		return "deletes are not allowed"
	case "record_limit":
		return "session push record limit exceeded"
	case "too_large":
		return "pack exceeds the size limit"
	case "batch_refused":
		return "another ref in this push was refused"
	case "unsupported_option":
		return "unsupported push capability or option"
	case "duplicate_ref":
		return "duplicate ref update"
	case "upstream_refused":
		return "upstream rejected the update"
	case "upstream_error":
		return "upstream did not confirm the update"
	case "busy":
		return "proxy is busy"
	default:
		return "invalid receive-pack request"
	}
}

func (u *updateList) report() []byte {
	var b bytes.Buffer
	if !u.status || len(u.updates) == 0 {
		refusal := Push{Reason: u.reason}
		if len(u.updates) > 0 {
			refusal = u.updates[0]
		}
		writePacket(&b, "ERR factory: push refused: "+message(refusal)+"\n")
	} else {
		writePacket(&b, "unpack ok\n")
		for _, p := range u.updates {
			if p.Accepted {
				writePacket(&b, "ok "+p.Ref+"\n")
			} else {
				writePacket(&b, "ng "+p.Ref+" factory: push refused: "+message(p)+"\n")
			}
		}
	}
	b.WriteString("0000")
	if !u.sideband {
		return b.Bytes()
	}
	var outer bytes.Buffer
	for b.Len() > 0 {
		writePacket(&outer, "\x01"+string(b.Next(65515)))
	}
	outer.WriteString("0000")
	return outer.Bytes()
}
