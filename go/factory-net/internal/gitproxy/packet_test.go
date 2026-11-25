package gitproxy

import (
	"bufio"
	"bytes"
	"strings"
	"testing"
)

func TestCommandBoundary(t *testing.T) {
	cmd := strings.Repeat("0", 40) + " " + strings.Repeat("1", 40) + " " + branch
	commands := func(lines ...string) string {
		var out bytes.Buffer
		for _, line := range lines {
			writePacket(&out, line)
		}
		return out.String() + "0000"
	}
	for _, tc := range []struct{ body, reason string }{
		{"0001", "malformed"}, {"ffff", "malformed"}, {"0018bad", "malformed"},
		{commands(cmd+"\x00report-status", cmd+"\x00report-status"), "malformed"},
		{commands(cmd + "\x00report-status push-options"), "unsupported_option"},
		{commands(cmd + "\x00report-status test-unknown"), "unsupported_option"},
		{commands(cmd+"\x00report-status", "bad command"), "malformed"},
	} {
		u := readUpdates(bufio.NewReader(strings.NewReader(tc.body)), []string{branch})
		if u.reason != tc.reason {
			t.Errorf("expected %s refusal", tc.reason)
		}
	}
	raw := commands(cmd + "\x00report-status side-band-64k agent=test-client")
	reader := bufio.NewReader(strings.NewReader(raw + "PACK"))
	u := readUpdates(reader, []string{branch})
	if pack, _ := reader.Peek(4); string(pack) != "PACK" || u.reason != "" || !u.sideband || !u.status || string(u.commands()) != commands(cmd+"\x00report-status") {
		t.Fatal("unexpected command boundary or capabilities")
	}
	readOnly := readUpdates(bufio.NewReader(strings.NewReader(raw)), nil)
	if readOnly.updates[0].Reason != "ref_not_allowed" {
		t.Fatal("fetch-only session granted write access")
	}
}

func TestSensitiveResponseAcrossReadBoundary(t *testing.T) {
	var out bytes.Buffer
	secret := "test-token-boundary"
	prefix := strings.Repeat("x", 32768+len(secret)-3)
	err := copyGit(&out, strings.NewReader(prefix+secret+"suffix"), []string{secret})
	if err == nil || strings.Trim(out.String(), "x") != "" {
		t.Fatal("split secret reached client")
	}
}
