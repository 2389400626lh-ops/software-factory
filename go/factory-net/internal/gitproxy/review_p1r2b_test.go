package gitproxy

// P1-R2b review proofs (docs/reviews/p1-r2b-codex-gemini-code.md). Each test is
// skipped. Remove its t.Skip line to see it fail on the commented assertion.

import (
	"bytes"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
)

// GIT-01: a sandbox can make the proxy keep an unlimited number of push records.
func TestReviewP1R2bPushRecordsAreBounded(t *testing.T) {
	t.Skip("GIT-01: push records grow without a limit")
	p := proxy(t, 0)
	s := open(t, p, request("http://127.0.0.1:9"))
	var body bytes.Buffer
	for i := 0; i < 1000; i++ {
		line := strings.Repeat("0", 40) + " " + strings.Repeat("1", 40) + " refs/heads/main"
		if i == 0 {
			line += "\x00report-status"
		}
		writePacket(&body, line)
	}
	body.WriteString("0000")
	const requests = 50
	for i := 0; i < requests; i++ {
		res, err := http.Post(s.RemoteURL+"/git-receive-pack", "application/x-git-receive-pack-request", bytes.NewReader(body.Bytes()))
		if err != nil {
			t.Fatal("git listener unavailable")
		}
		res.Body.Close()
		if res.StatusCode != 200 {
			t.Fatalf("got status %d", res.StatusCode)
		}
	}
	records, err := p.Pushes(s.ID)
	if err != nil {
		t.Fatal(err)
	}
	// Got 50000 after 50 requests of 77 KiB each. Nothing stops request 50,001.
	// The limit here is a placeholder for whatever cap is chosen.
	if len(records) > 10_000 {
		t.Fatalf("the session holds %d push records after %d refused requests", len(records), requests)
	}
}

// GIT-02: an accepted push is recorded as unconfirmed when the forge answers
// with report-status-v2 option lines, which the proxy itself offers upstream.
func TestReviewP1R2bStatusV2Options(t *testing.T) {
	t.Skip("GIT-02: report-status-v2 option lines turn an accepted push into upstream_error")
	old, head := strings.Repeat("0", 40), strings.Repeat("1", 40)
	var status bytes.Buffer
	writePacket(&status, "unpack ok\n")
	writePacket(&status, "ok "+branch+"\n")
	// gitprotocol-pack: "option" lines follow the "ok" line they describe.
	writePacket(&status, "option refname "+branch+"\n")
	writePacket(&status, "option new-oid "+head+"\n")
	status.WriteString("0000")
	var updated atomic.Bool
	up := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		updated.Store(true)
		w.Header().Set("Content-Type", "application/x-git-receive-pack-result")
		w.Write(status.Bytes())
	}))
	defer up.Close()
	p := proxy(t, 0)
	s := open(t, p, request(up.URL))
	var body bytes.Buffer
	writePacket(&body, old+" "+head+" "+branch+"\x00report-status-v2")
	body.WriteString("0000PACK")
	res, err := http.Post(s.RemoteURL+"/git-receive-pack", "application/x-git-receive-pack-request", &body)
	if err != nil {
		t.Fatal("git listener unavailable")
	}
	res.Body.Close()
	records, err := p.Pushes(s.ID)
	if err != nil || len(records) != 1 || !updated.Load() {
		t.Fatal("the push did not reach the forge")
	}
	// Got accepted=false, reason "upstream_error": the forge updated the ref.
	if !records[0].Accepted {
		t.Fatalf("the forge accepted the update; the proxy recorded %q", records[0].Reason)
	}
}
