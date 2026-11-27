package api

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"testing/synctest"
	"time"

	"tailscale.com/client/tailscale/apitype"
	"tailscale.com/tailcfg"
)

func TestDataGrantsExpireAndCanBeRevoked(t *testing.T) {
	tn := newFake(runningStatus())
	for ip, id := range map[string]tailcfg.StableNodeID{"100.64.0.1": "worker-a", "100.64.0.2": "worker-b"} {
		tn.whois[ip] = &apitype.WhoIsResponse{
			Node: &tailcfg.Node{StableID: id}, CapMap: tailcfg.PeerCapMap{factoryCapability: {`{"role":"worker"}`}},
		}
	}
	s := New(Config{Tailnet: tn, GitDataPort: 1})
	t.Cleanup(func() { s.Close(context.Background()) })
	h := s.Handler()
	call := func(method, path, jsonBody string, want int) {
		t.Helper()
		res := httptest.NewRecorder()
		h.ServeHTTP(res, httptest.NewRequest(method, path, strings.NewReader(jsonBody)))
		if res.Code != want {
			t.Fatalf("%s %s: got %d, want %d: %s", method, path, res.Code, want, res.Body.String())
		}
	}
	call("POST", "/data-plane", `{"port":81,"modelTarget":"http://127.0.0.1:1"}`, 201)
	install := func(id string, expiry time.Time, cap int64, want int) {
		t.Helper()
		body, err := json.Marshal(dataGrantRequest{
			ID: id, PeerID: "worker-a", ExpiresAt: expiry.UnixMilli(), MaxExpiresAt: cap, ModelToken: "test-token-model", GitSessionID: "s_test",
		})
		if err != nil {
			t.Fatal(err)
		}
		call("POST", "/data-plane/grants", string(body), want)
	}
	req := httptest.NewRequest("POST", "/model/openai/v1/responses", nil)
	req.Header.Set("Authorization", "Bearer test-token-model")
	req.RemoteAddr = "100.64.0.1:55555"
	call("DELETE", "/data-plane/grants/never-installed", "", 204)
	install("never-installed", time.Now().Add(time.Minute), 0, 409)
	call("DELETE", "/data-plane/grants/never-installed", "", 204)
	if s.dataGrantFor(req) != nil {
		t.Fatal("delayed install acquired a revoked grant")
	}
	const short = 300 * time.Millisecond
	install("expired", time.Now().Add(-time.Second), 0, 400)
	install("expiring", time.Now().Add(short), 0, 204)
	expiring := s.dataGrantFor(req)
	if expiring == nil {
		t.Fatal("live grant refused")
	}
	req.RemoteAddr = "100.64.0.2:55555"
	if s.dataGrantFor(req) != nil {
		t.Fatal("accepted another worker's token")
	}
	req.RemoteAddr = "100.64.0.1:55555"
	select {
	case <-expiring.Done():
	case <-time.After(3 * time.Second):
		t.Fatal("grant did not cancel at expiry")
	}
	cap := time.Now().Add(time.Minute).UnixMilli()
	future := fmt.Sprintf(`{"expiresAt":%d}`, cap)
	call("PUT", "/data-plane/grants/expiring", future, 404)
	if s.dataGrantFor(req) != nil {
		t.Fatal("expired grant accepted")
	}
	install("fixed", time.Now().Add(time.Second), 0, 204)
	call("PUT", "/data-plane/grants/fixed", future, 400)
	call("DELETE", "/data-plane/grants/fixed", "", 204)
	initial := time.Now().Add(short)
	install("invalid-cap", initial, initial.UnixMilli()-1, 400)
	install("renewed", initial, cap, 204)
	call("PUT", "/data-plane/grants/renewed", fmt.Sprintf(`{"expiresAt":%d}`, cap+1), 400)
	call("PUT", "/data-plane/grants/renewed", future, 204)
	call("PUT", "/data-plane/grants/renewed", future, 204)
	renewed := s.dataGrantFor(req)
	if renewed == nil {
		t.Fatal("renewed grant refused")
	}
	select {
	case <-renewed.Done():
		t.Fatal("renewal failed to move the deadline")
	case <-time.After(2 * short):
	}
	call("DELETE", "/data-plane/grants/renewed", "", 204)
	install("renewed", time.Now().Add(time.Second), cap, 409)
	if renewed.Err() == nil || s.dataGrantFor(req) != nil {
		t.Fatal("revocation left grant active")
	}
}

func TestDataGrantTombstonesExpireAtCap(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		s := New(Config{})
		s.dataPlane = &exposure{}
		h := s.Handler()
		const base = "/data-plane/grants"
		call := func(method, path, body string, want int) {
			t.Helper()
			res := httptest.NewRecorder()
			h.ServeHTTP(res, httptest.NewRequest(method, path, strings.NewReader(body)))
			if res.Code != want {
				t.Fatalf("%s %s: got %d, want %d", method, path, res.Code, want)
			}
		}
		install := func(id string, cap time.Time, want int) {
			t.Helper()
			body := fmt.Sprintf(`{"id":%q,"peerId":"worker","gitSessionId":"gs:run.1","expiresAt":%d,"maxExpiresAt":%d}`,
				id, time.Now().Add(time.Second).UnixMilli(), cap.UnixMilli())
			call("POST", base, body, want)
		}
		cap := time.Now().Add(2 * time.Second)
		install("known", cap, 204)
		call("DELETE", base+"/known", "", 204)
		install("known", cap, 409)
		time.Sleep(2 * time.Second)
		synctest.Wait()
		s.mu.Lock()
		count := len(s.revokedGrants)
		s.mu.Unlock()
		if count != 0 {
			t.Fatal("revoked IDs retained after their cap")
		}
		install("known", cap.Add(time.Second), 204)
	})
}

func TestUnknownDataGrantTombstoneExpires(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		s := New(Config{})
		s.dataPlane = &exposure{}
		h := s.Handler()
		callAPI(t, h, "DELETE", "/data-plane/grants/unknown", "", 204)
		body := fmt.Sprintf(`{"id":"unknown","peerId":"worker","gitSessionId":"gs:run.1","expiresAt":%d}`,
			time.Now().Add(time.Minute).UnixMilli())
		callAPI(t, h, "POST", "/data-plane/grants", body, 409)
		time.Sleep(6*time.Hour + 9*time.Minute)
		synctest.Wait()
		s.mu.Lock()
		count := len(s.revokedGrants)
		s.mu.Unlock()
		if count != 1 {
			t.Fatal("unknown tombstone expired before the longest lease cap")
		}
		time.Sleep(time.Minute)
		synctest.Wait()
		s.mu.Lock()
		count = len(s.revokedGrants)
		s.mu.Unlock()
		if count != 0 {
			t.Fatal("unknown tombstone was not cleaned up")
		}
	})
}

func TestDataGrantRevocationCapacityReservesLiveGrants(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		s := New(Config{})
		s.dataPlane = &exposure{}
		h := s.Handler()
		const base = "/data-plane/grants"
		body := fmt.Sprintf(`{"id":"live","peerId":"worker","gitSessionId":"gs:run.1","expiresAt":%d}`,
			time.Now().Add(time.Minute).UnixMilli())
		callAPI(t, h, "POST", base, body, 204)
		for i := range maxGrantRevocations - 1 {
			callAPI(t, h, "DELETE", fmt.Sprintf("%s/unknown-%d", base, i), "", 204)
		}
		callAPI(t, h, "DELETE", base+"/overflow", "", 503)
		callAPI(t, h, "DELETE", base+"/unknown-0", "", 204)
		callAPI(t, h, "DELETE", base+"/live", "", 204)
		callAPI(t, h, "POST", base, body, 409)
	})
}

func TestDataGrantTombstonesSurviveRestart(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		config := Config{StateDir: t.TempDir()}
		s := New(config)
		s.dataPlane = &exposure{}
		h := s.Handler()
		const base = "/data-plane/grants"
		grant := func(id string) string {
			expiry := time.Now().Add(time.Minute).UnixMilli()
			return fmt.Sprintf(`{"id":%q,"peerId":"worker","gitSessionId":"gs:run.1","expiresAt":%d}`, id, expiry)
		}
		callAPI(t, h, "POST", base, grant("known"), 204)
		callAPI(t, h, "DELETE", base+"/known", "", 204)
		callAPI(t, h, "DELETE", base+"/unknown", "", 204)
		s.dataPlane = nil
		s.Close(t.Context())

		s = New(config)
		s.dataPlane = &exposure{}
		h = s.Handler()
		callAPI(t, h, "POST", base, grant("known"), 409)
		callAPI(t, h, "POST", base, grant("unknown"), 409)
		time.Sleep(time.Minute)
		synctest.Wait()
		callAPI(t, h, "POST", base, grant("known"), 204)
		callAPI(t, h, "DELETE", base+"/known", "", 204)
		callAPI(t, h, "POST", base, grant("unknown"), 409)
	})
}

func TestDataGrantRevocationWriteFailureCanBeRetried(t *testing.T) {
	dir := t.TempDir()
	s := New(Config{StateDir: dir})
	t.Cleanup(func() { s.Close(context.Background()) })
	h := s.Handler()
	path := filepath.Join(dir, "data-grant-revocations.json")
	if err := os.Mkdir(path, 0o700); err != nil {
		t.Fatal(err)
	}
	callAPI(t, h, "DELETE", "/data-plane/grants/unknown", "", 503)
	if err := os.Remove(path); err != nil {
		t.Fatal(err)
	}
	callAPI(t, h, "DELETE", "/data-plane/grants/unknown", "", 204)
	restarted := New(Config{StateDir: dir})
	t.Cleanup(func() { restarted.Close(context.Background()) })
	restarted.dataPlane = &exposure{}
	expiry := time.Now().Add(time.Minute).UnixMilli()
	body := fmt.Sprintf(`{"id":"unknown","peerId":"worker","gitSessionId":"gs:run.1","expiresAt":%d}`, expiry)
	callAPI(t, restarted.Handler(), "POST", "/data-plane/grants", body, 409)
	restarted.dataPlane = nil
}
