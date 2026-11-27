package api

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/agentrail-co/software-factory/go/factory-net/internal/gitproxy"
)

const sessionRef = "refs/heads/factory/run-1/implement"

func callAPI(t *testing.T, handler http.Handler, method, path, body string, want int) *httptest.ResponseRecorder {
	t.Helper()
	w := httptest.NewRecorder()
	handler.ServeHTTP(w, httptest.NewRequest(method, path, strings.NewReader(body)))
	if w.Code != want {
		t.Fatalf("%s %s: status %d, want %d", method, path, w.Code, want)
	}
	return w
}

func openGitSession(t *testing.T, handler http.Handler, upstream string, expiry, cap int64) gitproxy.Remote {
	t.Helper()
	body := fmt.Sprintf(`{
		"runId":"run-1","stage":{"id":"implement","attempt":1},
		"repo":"owner/project","upstream":%q,"pushRefs":[%q],"reach":"loopback",
		"expiresAt":%d,"maxExpiresAt":%d,"credential":{"token":"test-token-git","expiresAt":%d}
	}`, upstream+"/owner/project.git", sessionRef, expiry, cap, time.Now().Add(time.Minute).UnixMilli())
	w := callAPI(t, handler, "POST", "/git/sessions", body, 201)
	var remote gitproxy.Remote
	if err := json.Unmarshal(w.Body.Bytes(), &remote); err != nil {
		t.Fatal("invalid open response")
	}
	return remote
}

func gitFetchStatus(t *testing.T, remote gitproxy.Remote) int {
	t.Helper()
	res, err := http.Get(remote.RemoteURL + "/info/refs?service=git-upload-pack")
	if err != nil {
		t.Fatal("git fetch failed")
	}
	res.Body.Close()
	return res.StatusCode
}

func TestGitSessionExtend(t *testing.T) {
	up := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/x-git-upload-pack-advertisement")
		io.WriteString(w, "0000")
	}))
	defer up.Close()
	proxy, err := gitproxy.Start(gitproxy.Config{})
	if err != nil {
		t.Fatal(err)
	}
	defer proxy.Close()
	h := GitHandler(proxy)
	now := time.Now()
	initial, extended, cap := now.Add(500*time.Millisecond), now.Add(1500*time.Millisecond), now.Add(2*time.Second)
	remote := openGitSession(t, h, up.URL, initial.UnixMilli(), cap.UnixMilli())
	path := "/git/sessions/" + remote.ID + "/extend"
	extend := func(expiry int64, status int) {
		t.Helper()
		body := fmt.Sprintf(`{"expiresAt":%d}`, expiry)
		w := callAPI(t, h, "POST", path, body, status)
		if status == 200 {
			var reply struct{ ExpiresAt int64 }
			if json.Unmarshal(w.Body.Bytes(), &reply) != nil || reply.ExpiresAt != expiry {
				t.Fatal("extend did not return the renewed expiry")
			}
		}
	}
	extend(initial.UnixMilli()-1, 400)
	extend(cap.UnixMilli()+1, 400)
	extend(extended.UnixMilli(), 200)
	extend(extended.UnixMilli(), 200) // a lost response can be retried
	extend(initial.UnixMilli(), 400)
	reopened := openGitSession(t, h, up.URL, initial.UnixMilli(), cap.UnixMilli())
	if reopened.ID != remote.ID || reopened.ExpiresAt != extended.UnixMilli() {
		t.Fatal("replaying open replaced or shortened the extended session")
	}
	callAPI(t, h, "GET", path, "", 405)
	time.Sleep(time.Until(initial))
	if gitFetchStatus(t, remote) != 200 {
		t.Fatal("session lapsed at its original expiry")
	}
	time.Sleep(time.Until(extended))
	if gitFetchStatus(t, remote) != 404 {
		t.Fatal("session outlived its renewed expiry")
	}
	extend(cap.UnixMilli(), 404)
	sessionPath := "/git/sessions/" + remote.ID
	callAPI(t, h, "POST", sessionPath+"/freeze", "", 200)
	w := callAPI(t, h, "GET", sessionPath+"/pushes", "", 200)
	if strings.TrimSpace(w.Body.String()) != "[]" {
		t.Fatal("unexpected push evidence after expiry")
	}
	callAPI(t, h, "POST", "/git/sessions/unknown/freeze", "", 404)
}

func TestGitSessionFreeze(t *testing.T) {
	var writes atomic.Int32
	up := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method == "POST" {
			writes.Add(1)
			w.Header().Set("Content-Type", "application/x-git-receive-pack-result")
			io.WriteString(w, "000eunpack ok\n0000")
			return
		}
		w.Header().Set("Content-Type", "application/x-git-upload-pack-advertisement")
		io.WriteString(w, "0000")
	}))
	defer up.Close()
	proxy, err := gitproxy.Start(gitproxy.Config{})
	if err != nil {
		t.Fatal(err)
	}
	defer proxy.Close()
	h := GitHandler(proxy)
	expiresAt := time.Now().Add(time.Minute).UnixMilli()
	remote := openGitSession(t, h, up.URL, expiresAt, expiresAt)
	path := "/git/sessions/" + remote.ID
	for range 2 {
		w := callAPI(t, h, "POST", path+"/freeze", "", 200)
		var reply struct{ Frozen bool }
		if json.Unmarshal(w.Body.Bytes(), &reply) != nil || !reply.Frozen {
			t.Fatal("freeze did not acknowledge the frozen state")
		}
	}
	if gitFetchStatus(t, remote) != 200 {
		t.Fatal("freeze interrupted fetches")
	}
	line := strings.Repeat("a", 40) + " " + strings.Repeat("b", 40) + " " + sessionRef + "\x00report-status"
	res, err := http.Post(remote.RemoteURL+"/git-receive-pack", "application/x-git-receive-pack-request", strings.NewReader(fmt.Sprintf("%04x%s0000PACK", len(line)+4, line)))
	if err != nil {
		t.Fatal("receive-pack request failed")
	}
	body, readErr := io.ReadAll(res.Body)
	res.Body.Close()
	if readErr != nil || res.StatusCode != 200 || !strings.Contains(string(body), "ng "+sessionRef) || !strings.Contains(string(body), "frozen") || writes.Load() != 0 {
		t.Fatal("push was not refused at the proxy")
	}
	before := callAPI(t, h, "GET", path+"/pushes", "", 200)
	var records []gitproxy.Push
	if json.Unmarshal(before.Body.Bytes(), &records) != nil || len(records) != 1 || records[0].Ref != sessionRef || records[0].Accepted || records[0].Reason != "frozen" {
		t.Fatal("missing frozen push evidence")
	}
	callAPI(t, h, "DELETE", path, "", 204)
	if gitFetchStatus(t, remote) != 404 {
		t.Fatal("close did not revoke the frozen session")
	}
	after := callAPI(t, h, "GET", path+"/pushes", "", 200)
	if after.Body.String() != before.Body.String() {
		t.Fatal("close changed frozen push evidence")
	}
}

func TestGitSessionFreezeAfterClose(t *testing.T) {
	proxy, err := gitproxy.Start(gitproxy.Config{})
	if err != nil {
		t.Fatal(err)
	}
	defer proxy.Close()
	h := GitHandler(proxy)
	expiresAt := time.Now().Add(time.Minute).UnixMilli()
	remote := openGitSession(t, h, "http://127.0.0.1:9", expiresAt, expiresAt)
	path := "/git/sessions/" + remote.ID
	callAPI(t, h, "DELETE", path, "", 204)
	if gitFetchStatus(t, remote) != 404 {
		t.Fatal("close left session active")
	}
	callAPI(t, h, "POST", path+"/freeze", "", 200)
	callAPI(t, h, "GET", path+"/pushes", "", 200)
}

func TestGitSessionNamedOpen(t *testing.T) {
	proxy, err := gitproxy.Start(gitproxy.Config{})
	if err != nil {
		t.Fatal(err)
	}
	defer proxy.Close()
	h := GitHandler(proxy)
	now := time.Now()
	open := func(id string, attempt int, expiry, cap time.Time, want int) []byte {
		t.Helper()
		body := fmt.Sprintf(`{
			"id":%q,"runId":"run-1","stage":{"id":"implement","attempt":%d},
			"repo":"owner/project","upstream":"https://example.invalid/owner/project.git",
			"reach":"loopback","expiresAt":%d,"maxExpiresAt":%d,
			"credential":{"token":"test-token-git","expiresAt":%d}
		}`, id, attempt, expiry.UnixMilli(), cap.UnixMilli(), now.Add(time.Minute).UnixMilli())
		return callAPI(t, h, "POST", "/git/sessions", body, want).Body.Bytes()
	}
	cap := now.Add(time.Minute)
	const id = "gs:run-1.implement"
	for _, bad := range []string{"", ".", "..", "bad/id", strings.Repeat("a", 129)} {
		open(bad, 1, cap, cap, 400)
	}
	first := open(id, 1, cap, cap, 201)
	if again := open(id, 1, cap, cap, 201); string(first) != string(again) {
		t.Fatal("retry returned a different session")
	}
	open(id, 2, cap, cap, 409)
	open("gs:different", 1, cap, cap, 409)
	callAPI(t, h, "DELETE", "/git/sessions/"+id, "", 204)
	open(id, 1, cap, cap, 409)
}

func TestGitSessionRevokeBeforeOpen(t *testing.T) {
	proxy, err := gitproxy.Start(gitproxy.Config{})
	if err != nil {
		t.Fatal(err)
	}
	defer proxy.Close()
	h := GitHandler(proxy)
	callAPI(t, h, "DELETE", "/git/sessions/gs:delayed", "", 204)
	expiry := time.Now().Add(time.Minute).UnixMilli()
	body := fmt.Sprintf(`{
		"id":"gs:delayed","runId":"run-1","stage":{"id":"implement","attempt":1},
		"repo":"owner/project","upstream":"https://example.invalid/owner/project.git",
		"reach":"loopback","expiresAt":%d,
		"credential":{"token":"test-token-git","expiresAt":%d}
	}`, expiry, expiry)
	callAPI(t, h, "POST", "/git/sessions", body, 409)
}

func TestGitSessionFreezeCanceledRequest(t *testing.T) {
	proxy, err := gitproxy.Start(gitproxy.Config{})
	if err != nil {
		t.Fatal(err)
	}
	defer proxy.Close()
	h := GitHandler(proxy)
	expiry := time.Now().Add(time.Minute).UnixMilli()
	remote := openGitSession(t, h, "http://127.0.0.1", expiry, expiry)
	path := "/git/sessions/" + remote.ID + "/freeze"
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	w := httptest.NewRecorder()
	h.ServeHTTP(w, httptest.NewRequestWithContext(ctx, "POST", path, nil))
	if w.Code != http.StatusRequestTimeout {
		t.Fatalf("canceled freeze returned %d", w.Code)
	}
	callAPI(t, h, "POST", path, "", 200)
}
