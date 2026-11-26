package node

import (
	"bufio"
	"context"
	"encoding/json"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"tailscale.com/net/netns"
	"tailscale.com/tailcfg"
	"tailscale.com/tstest/integration"
	"tailscale.com/tstest/integration/testcontrol"
	"tailscale.com/types/logger"

	"github.com/agentrail-co/software-factory/go/factory-net/internal/api"
	"github.com/agentrail-co/software-factory/go/factory-net/internal/relay"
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
	chunks := make(chan struct{})
	be := serveUnix(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/openai/v1/responses" {
			_, _ = io.WriteString(w, "first\n")
			w.(http.Flusher).Flush()
			select {
			case <-chunks:
			case <-r.Context().Done():
				return
			}
			_, _ = io.WriteString(w, "second\n")
			return
		}
		res, err := worker.WhoIs(r.Context(), r.Header.Get(api.HeaderRemoteAddr))
		if err != nil {
			http.Error(w, err.Error(), 500)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(api.WhoIsFrom(res))
	}))
	defer close(chunks)

	// Only model traffic is used here. The Git data path is covered in the
	// API and relay suites with separate, fixed local upstreams.
	workerAPI := api.New(api.Config{Tailnet: worker, GitDataPort: 1})
	t.Cleanup(func() { workerAPI.Close(context.Background()) })
	if _, err := workerAPI.Expose(api.ExposeRequest{Port: 80, Target: "unix:" + be, Private: true}); err != nil {
		t.Fatal(err)
	}
	callerServer := api.New(api.Config{Tailnet: caller})
	t.Cleanup(func() { callerServer.Close(context.Background()) })
	callerAPI := httptest.NewServer(callerServer.Handler())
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
	setup := httptest.NewRecorder()
	config, err := json.Marshal(api.DataPlaneRequest{Port: 81, ModelTarget: "unix:" + be})
	if err != nil {
		t.Fatal(err)
	}
	workerAPI.Handler().ServeHTTP(setup, httptest.NewRequest("POST", "/data-plane", strings.NewReader(string(config))))
	if setup.Code != http.StatusCreated {
		t.Fatalf("start data plane: %d %s", setup.Code, setup.Body.String())
	}
	workerRelay := httptest.NewServer(relay.Worker(relay.Upstream{
		Origin: &url.URL{Scheme: "http", Host: "localhost", Path: "/proxy/http/worker-a:81"},
		Socket: serveUnix(t, callerServer.Handler()),
	}))
	defer workerRelay.Close()

	client := &http.Client{Timeout: 5 * time.Second}
	endpoint := workerRelay.URL + "/model/openai/v1/responses"
	grant := httptest.NewRecorder()
	grantBody, err := json.Marshal(map[string]any{
		"id": "test-lease", "peerId": who.Node.ID, "modelToken": "test-token-model",
		"expiresAt": time.Now().Add(time.Minute).UnixMilli(),
	})
	if err != nil {
		t.Fatal(err)
	}
	workerAPI.Handler().ServeHTTP(grant, httptest.NewRequest("POST", "/data-plane/grants", strings.NewReader(string(grantBody))))
	if grant.Code != http.StatusNoContent {
		t.Fatalf("install worker grant: %d %s", grant.Code, grant.Body)
	}
	get := func() (*http.Response, error) {
		req, err := http.NewRequestWithContext(ctx, http.MethodGet, endpoint, nil)
		if err != nil {
			return nil, err
		}
		req.Header.Set("Authorization", "Bearer test-token-model")
		return client.Do(req)
	}

	res, err = get()
	if err != nil {
		t.Fatal(err)
	}
	res.Body.Close()
	if res.StatusCode != http.StatusForbidden {
		t.Fatalf("ungranted node: got %d, want 403", res.StatusCode)
	}

	control.SetGlobalAppCaps(tailcfg.PeerCapMap{
		"agentrail.dev/cap/factory": {`{"role":"worker","pools":["test"]}`},
	})
	for {
		res, err = get()
		if err != nil {
			t.Fatal(err)
		}
		if res.StatusCode == http.StatusOK {
			break
		}
		res.Body.Close()
		if res.StatusCode != http.StatusForbidden || ctx.Err() != nil {
			t.Fatalf("granted node never accepted: got %d", res.StatusCode)
		}
		time.Sleep(100 * time.Millisecond)
	}
	defer res.Body.Close()
	stream := bufio.NewReader(res.Body)
	if line, err := stream.ReadString('\n'); err != nil || line != "first\n" {
		t.Fatalf("first chunk: %q %v", line, err)
	}
	chunks <- struct{}{}
	if line, err := stream.ReadString('\n'); err != nil || line != "second\n" {
		t.Fatalf("second chunk: %q %v", line, err)
	}
}

func serveUnix(t *testing.T, handler http.Handler) string {
	t.Helper()
	path := filepath.Join(shortTempDir(t), "http.sock")
	ln, err := ListenUnix(path)
	if err != nil {
		t.Fatal(err)
	}
	srv := &http.Server{Handler: handler}
	t.Cleanup(func() { srv.Close() })
	t.Cleanup(func() { ln.Close() })
	go srv.Serve(ln)
	if _, ok := ln.Addr().(*net.UnixAddr); !ok {
		t.Fatal("expected Unix listener")
	}
	return path
}
