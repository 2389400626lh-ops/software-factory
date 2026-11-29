package api

import (
	"fmt"
	"net/http/httptest"
	"strconv"
	"strings"
	"testing"
	"time"
)

func TestRelayNoncesAreDeviceScopedAndFailClosed(t *testing.T) {
	var c nonceCache
	now := time.Now()
	for i := 0; i < 4096; i++ {
		if !c.accept("first", strconv.Itoa(i), now) {
			t.Fatal("below quota")
		}
	}
	if c.accept("first", "0", now) || c.accept("first", "unused", now) {
		t.Fatal("replay or overflow")
	}
	if !c.accept("second", "0", now) {
		t.Fatal("other device denied")
	}
	if c.accept("first", "0", now.Add(2*time.Minute)) {
		t.Fatal("early eviction")
	}
	if !c.accept("first", "0", now.Add(2*time.Minute+time.Millisecond)) {
		t.Fatal("expired entry retained")
	}
}

// A restarted verifier loads the previous generation's live IDs as tombstones even
// if that process did not have a chance to run its shutdown hooks.
func TestDeviceGrantCapSurvivesUncleanRestart(t *testing.T) {
	dir := t.TempDir()
	first := New(Config{StateDir: dir})
	first.dataPlane = &exposure{https: &HTTPSPlane{}}
	id := "dp:restart"
	key := "sha256:" + strings.Repeat("1", 64)
	until := time.Now().Add(time.Minute).UnixMilli()
	cap := until + int64(time.Hour/time.Millisecond)
	body := fmt.Sprintf(`{"id":%q,"peerId":%q,"device":{"node":"test-worker","key":%q},"modelToken":"test-token-model","expiresAt":%d,"maxExpiresAt":%d}`, id, key, key, until, cap)
	res := httptest.NewRecorder()
	first.handleInstallDataGrant(res, httptest.NewRequest("POST", "/data-plane/grants", strings.NewReader(body)))
	if res.Code != 204 {
		t.Fatal(res.Code, res.Body)
	}
	second := New(Config{StateDir: dir})
	second.dataPlane = &exposure{https: &HTTPSPlane{}}
	res = httptest.NewRecorder()
	second.handleInstallDataGrant(res, httptest.NewRequest("POST", "/data-plane/grants", strings.NewReader(body)))
	if res.Code != 409 || second.revokedGrants[id] == nil || second.revokedGrants[id].cap != cap {
		t.Fatal("lost generation cap", res.Code)
	}
	first.mu.Lock()
	first.removeDataGrant(first.grants[id])
	first.mu.Unlock()
	second.revokedGrants[id].timer.Stop()
}
