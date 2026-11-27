// Command fakenode is factory-net's node API with the tailnet replaced, for tests only: the real
// API server, data plane, exposures and Git proxy, over a fake tailnet on loopback. The TypeScript
// cross-process tests (packages/cli/test/serve-workers.test.ts) keep one running across a
// coordinator restart (P2-R2a H3). It is never part of a release: it lives under testdata, which
// the go tool leaves out of ./... and the release builds.
//
//   - Tailnet ports are loopback TCP listeners. GET /fake/listeners on the API socket lists them.
//   - Every caller is the one tagged worker named by --worker, holding a factory worker grant for
//     --pools: the tests run the worker and the coordinator against the same node.
//   - Dials go to the loopback listener of the port asked for, whichever tailnet address names it.
package main

import (
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"net"
	"net/http"
	"net/netip"
	"os"
	"os/signal"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"

	"tailscale.com/client/tailscale/apitype"
	"tailscale.com/ipn/ipnstate"
	"tailscale.com/tailcfg"
	"tailscale.com/types/key"
	"tailscale.com/types/views"

	"github.com/agentrail-co/software-factory/go/factory-net/internal/api"
	"github.com/agentrail-co/software-factory/go/factory-net/internal/gitproxy"
	"github.com/agentrail-co/software-factory/go/factory-net/internal/node"
)

const capability = "agentrail.dev/cap/factory"

type tailnet struct {
	mu        sync.Mutex
	worker    string
	workerID  string
	grant     string
	peer      string
	listeners map[int]net.Listener
}

func (t *tailnet) Status(context.Context) (*ipnstate.Status, error) {
	tags := views.SliceOf([]string{"tag:factory-worker"})
	self := netip.MustParseAddr("100.64.0.10")
	peer := netip.MustParseAddr("100.64.0.20")
	return &ipnstate.Status{
		Version:        "fake",
		BackendState:   "Running",
		TailscaleIPs:   []netip.Addr{self},
		MagicDNSSuffix: "fake.test",
		Self: &ipnstate.PeerStatus{
			ID: tailcfg.StableNodeID(t.workerID), HostName: t.worker, DNSName: t.worker + ".fake.test.",
			OS: "linux", UserID: 3, Tags: &tags, Online: true, TailscaleIPs: []netip.Addr{self},
		},
		Peer: map[key.NodePublic]*ipnstate.PeerStatus{
			key.NewNode().Public(): {
				ID: "nCoordinator", HostName: t.peer, DNSName: t.peer + ".fake.test.", OS: "linux",
				UserID: 3, Tags: &tags, Online: true, Active: true, TailscaleIPs: []netip.Addr{peer},
			},
		},
		User: map[tailcfg.UserID]tailcfg.UserProfile{3: {ID: 3, LoginName: "tagged-devices"}},
	}, nil
}

func (t *tailnet) WhoIs(_ context.Context, addr string) (*apitype.WhoIsResponse, error) {
	ip := addr
	if ap, err := netip.ParseAddrPort(addr); err == nil {
		ip = ap.Addr().String()
	}
	if ip != "127.0.0.1" && ip != "::1" {
		return nil, api.ErrPeerNotFound
	}
	return &apitype.WhoIsResponse{
		Node: &tailcfg.Node{
			StableID:  tailcfg.StableNodeID(t.workerID),
			Name:      t.worker + ".fake.test.",
			Hostinfo:  (&tailcfg.Hostinfo{Hostname: t.worker}).View(),
			Tags:      []string{"tag:factory-worker"},
			Addresses: []netip.Prefix{netip.MustParsePrefix("100.64.0.10/32")},
		},
		UserProfile: &tailcfg.UserProfile{ID: 3, LoginName: "tagged-devices"},
		CapMap:      tailcfg.PeerCapMap{capability: {tailcfg.RawMessage(t.grant)}},
	}, nil
}

func (t *tailnet) Listen(addr string) (net.Listener, error) {
	port, err := strconv.Atoi(strings.TrimPrefix(addr, ":"))
	if err != nil {
		return nil, fmt.Errorf("listen %q: %w", addr, err)
	}
	t.mu.Lock()
	defer t.mu.Unlock()
	if t.listeners[port] != nil {
		return nil, errors.New("address in use")
	}
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		return nil, err
	}
	t.listeners[port] = ln
	return &tracked{Listener: ln, close: func() {
		t.mu.Lock()
		if t.listeners[port] == ln {
			delete(t.listeners, port)
		}
		t.mu.Unlock()
	}}, nil
}

func (t *tailnet) CertPair(context.Context, string) ([]byte, []byte, error) {
	return nil, nil, errors.New("the fake tailnet does not issue certificates")
}

func (t *tailnet) Dial(ctx context.Context, addr string) (net.Conn, error) {
	_, p, err := net.SplitHostPort(addr)
	if err != nil {
		return nil, err
	}
	port, _ := strconv.Atoi(p)
	t.mu.Lock()
	ln := t.listeners[port]
	t.mu.Unlock()
	if ln == nil {
		return nil, fmt.Errorf("dial %s: connection refused", addr)
	}
	var d net.Dialer
	return d.DialContext(ctx, "tcp", ln.Addr().String())
}

type tracked struct {
	net.Listener
	once  sync.Once
	close func()
}

func (l *tracked) Close() error {
	l.once.Do(l.close)
	return l.Listener.Close()
}

func freePort() (int, error) {
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		return 0, err
	}
	defer ln.Close()
	return ln.Addr().(*net.TCPAddr).Port, nil
}

func main() {
	socket := flag.String("socket", "", "API socket (required)")
	stateDir := flag.String("state-dir", "", "state directory for data-plane revocations")
	worker := flag.String("worker", "worker-a", "the worker's host name, and this node's")
	pools := flag.String("pools", "workers", "the worker grant's pools, comma-separated")
	peer := flag.String("coordinator", "coord", "the coordinator peer's host name")
	flag.Parse()
	if *socket == "" {
		fmt.Fprintln(os.Stderr, "fakenode: --socket is required")
		os.Exit(2)
	}
	grant, _ := json.Marshal(map[string]any{"role": "worker", "pools": strings.Split(*pools, ",")})
	tn := &tailnet{worker: *worker, workerID: "n" + *worker, grant: string(grant), peer: *peer, listeners: map[int]net.Listener{}}
	gitPort, err := freePort()
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
	git, err := gitproxy.Start(gitproxy.Config{Port: gitPort, MaxPackBytes: 32 << 20})
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
	defer git.Close()
	srv := api.New(api.Config{
		GitProxy: git, GitDataPort: gitPort, Tailnet: tn, StateDir: *stateDir,
		Logf: func(f string, a ...any) { fmt.Fprintf(os.Stderr, f+"\n", a...) },
	})
	mux := http.NewServeMux()
	mux.HandleFunc("GET /fake/listeners", func(w http.ResponseWriter, _ *http.Request) {
		tn.mu.Lock()
		out := map[string]string{}
		for port, ln := range tn.listeners {
			out[strconv.Itoa(port)] = ln.Addr().String()
		}
		tn.mu.Unlock()
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(out)
	})
	mux.Handle("/", srv.Handler())
	ln, err := node.ListenUnix(*socket)
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	httpSrv := &http.Server{Handler: mux, ReadHeaderTimeout: 10 * time.Second}
	go func() { _ = httpSrv.Serve(ln) }()
	fmt.Println(`{"event":"ready"}`)
	<-ctx.Done()
	shut, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	srv.Close(shut)
	_ = httpSrv.Shutdown(shut)
}
