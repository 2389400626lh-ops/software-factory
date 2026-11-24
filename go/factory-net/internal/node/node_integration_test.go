package node

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"tailscale.com/net/netns"
	"tailscale.com/tailcfg"
	"tailscale.com/tstest/integration"
	"tailscale.com/tstest/integration/testcontrol"
	"tailscale.com/types/logger"

	"github.com/agentrail-co/software-factory/go/factory-net/internal/api"
)

// The control-server and DERP setup below is adapted from startControl in
// tailscale.com/tsnet/tsnet_test.go at v1.104.7
// (commit cbc74fe48ef1b1649f69a4d9a602319427e25102).
// Copyright (c) 2020 Tailscale Inc & contributors. BSD-3-Clause; see
// THIRD_PARTY.md.

// TestTwoNodesOverInProcessControl runs two real tsnet nodes against
// Tailscale's in-process test control server and DERP, with no Docker and
// no network beyond loopback. One node exposes a local server; the other
// calls it through its outbound proxy; the server identifies the caller
// with WhoIs. The Headscale path, tags and ACLs are covered by
// spikes/net/run.sh.
func TestTwoNodesOverInProcessControl(t *testing.T) {
	if testing.Short() {
		t.Skip("starts two tsnet nodes; skipped with -short")
	}
	netns.SetEnabled(false)
	t.Cleanup(func() { netns.SetEnabled(true) })

	derpMap := integration.RunDERPAndSTUN(t, logger.Discard, "127.0.0.1")
	control := &testcontrol.Server{
		DERPMap:        derpMap,
		DNSConfig:      &tailcfg.DNSConfig{Proxied: true},
		MagicDNSDomain: "factory.test",
		Logf:           logger.Discard,
	}
	control.HTTPTestServer = httptest.NewUnstartedServer(control)
	control.HTTPTestServer.Start()
	t.Cleanup(control.HTTPTestServer.Close)

	ctx, cancel := context.WithTimeout(context.Background(), 60*time.Second)
	defer cancel()
	start := func(hostname string) *Node {
		n, err := Start(Options{
			ControlURL: control.HTTPTestServer.URL,
			StateDir:   t.TempDir(),
			Hostname:   hostname,
			Ephemeral:  true,
		})
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { n.Close() })
		if _, err := n.Up(ctx); err != nil {
			t.Fatalf("%s: up: %v", hostname, err)
		}
		return n
	}
	worker := start("worker-a")
	caller := start("caller-b")

	// The "TypeScript server": asks the worker's node who is calling.
	be := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		res, err := worker.WhoIs(r.Context(), r.Header.Get(api.HeaderRemoteAddr))
		if err != nil {
			http.Error(w, err.Error(), 500)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(api.WhoIsFrom(res))
	}))
	t.Cleanup(be.Close)

	workerAPI := api.New(api.Config{Tailnet: worker})
	t.Cleanup(func() { workerAPI.Close(context.Background()) })
	if _, err := workerAPI.Expose(api.ExposeRequest{Port: 80, Target: be.URL}); err != nil {
		t.Fatal(err)
	}
	callerAPI := httptest.NewServer(api.New(api.Config{Tailnet: caller}).Handler())
	t.Cleanup(callerAPI.Close)

	// The first packets can race DERP setup, so retry for a while.
	var body []byte
	var code int
	for {
		res, err := http.Get(callerAPI.URL + "/proxy/http/worker-a/whoami")
		if err == nil {
			body, _ = io.ReadAll(res.Body)
			res.Body.Close()
			code = res.StatusCode
			if code == 200 {
				break
			}
		}
		if ctx.Err() != nil {
			t.Fatalf("worker never answered: %d %s %v", code, body, err)
		}
		time.Sleep(250 * time.Millisecond)
	}
	var who api.WhoIs
	if err := json.Unmarshal(body, &who); err != nil {
		t.Fatalf("%v: %s", err, body)
	}
	if who.Node.HostName != "caller-b" || who.Kind != api.KindUser || who.User == nil {
		t.Errorf("WhoIs should name the caller: %s", body)
	}

	// WhoIs over the API for an address nobody has.
	workerSrv := httptest.NewServer(workerAPI.Handler())
	t.Cleanup(workerSrv.Close)
	res, err := http.Get(workerSrv.URL + "/whois?addr=100.100.100.1:1")
	if err != nil {
		t.Fatal(err)
	}
	res.Body.Close()
	if res.StatusCode != 404 {
		t.Errorf("unknown addr: got %d, want 404", res.StatusCode)
	}
}
