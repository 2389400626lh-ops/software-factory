package api

import (
	"context"
	"errors"
	"fmt"
	"net"
	"net/netip"
	"sync"
	"time"

	"tailscale.com/client/tailscale/apitype"
	"tailscale.com/ipn/ipnstate"
	"tailscale.com/tailcfg"
	"tailscale.com/types/key"
	"tailscale.com/types/views"
)

// fakeTailnet stands in for tsnet. Tailnet listeners are loopback TCP
// listeners; tailnet dials go to whatever `routes` maps the address to.
type fakeTailnet struct {
	mu        sync.Mutex
	st        *ipnstate.Status
	whois     map[string]*apitype.WhoIsResponse // keyed by IP
	listeners map[string]net.Listener           // keyed by tailnet addr, e.g. ":80"
	routes    map[string]string                 // tailnet ip:port -> loopback addr
	dialed    []string
	certPair  func(context.Context, string) ([]byte, []byte, error)
}

func newFake(st *ipnstate.Status) *fakeTailnet {
	return &fakeTailnet{
		st:        st,
		whois:     map[string]*apitype.WhoIsResponse{},
		listeners: map[string]net.Listener{},
		routes:    map[string]string{},
	}
}

func (f *fakeTailnet) Status(context.Context) (*ipnstate.Status, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.st, nil
}

func (f *fakeTailnet) WhoIs(_ context.Context, addr string) (*apitype.WhoIsResponse, error) {
	ip := addr
	if ap, err := netip.ParseAddrPort(addr); err == nil {
		ip = ap.Addr().String()
	}
	if r, ok := f.whois[ip]; ok {
		return r, nil
	}
	return nil, ErrPeerNotFound
}

func (f *fakeTailnet) Listen(addr string) (net.Listener, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if _, ok := f.listeners[addr]; ok {
		return nil, errors.New("address in use")
	}
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		return nil, err
	}
	f.listeners[addr] = ln
	return &trackedListener{Listener: ln, onClose: func() {
		f.mu.Lock()
		delete(f.listeners, addr)
		f.mu.Unlock()
	}}, nil
}

func (f *fakeTailnet) CertPair(ctx context.Context, domain string) ([]byte, []byte, error) {
	if f.certPair == nil {
		return nil, nil, errors.New("no certificate provider in this test")
	}
	return f.certPair(ctx, domain)
}

func (f *fakeTailnet) Dial(ctx context.Context, addr string) (net.Conn, error) {
	f.mu.Lock()
	f.dialed = append(f.dialed, addr)
	to, ok := f.routes[addr]
	f.mu.Unlock()
	if !ok {
		<-ctx.Done() // like a packet filter that drops the SYN
		return nil, ctx.Err()
	}
	var d net.Dialer
	return d.DialContext(ctx, "tcp", to)
}

// loopbackAddr is where the fake serves a tailnet port.
func (f *fakeTailnet) loopbackAddr(tailnetAddr string) string {
	f.mu.Lock()
	defer f.mu.Unlock()
	ln, ok := f.listeners[tailnetAddr]
	if !ok {
		return ""
	}
	return ln.Addr().String()
}

type trackedListener struct {
	net.Listener
	once    sync.Once
	onClose func()
}

func (l *trackedListener) Close() error {
	l.once.Do(l.onClose)
	return l.Listener.Close()
}

// A small tailnet: this node is worker-1 (tagged); peers are worker-2
// (tagged, direct path) and alice's laptop (user-owned, relayed).
func runningStatus() *ipnstate.Status {
	tags := views.SliceOf([]string{"tag:worker"})
	k1, k2 := key.NewNode().Public(), key.NewNode().Public()
	return &ipnstate.Status{
		Version:        "1.104.7",
		BackendState:   "Running",
		TailscaleIPs:   []netip.Addr{netip.MustParseAddr("100.64.0.2"), netip.MustParseAddr("fd7a:115c:a1e0::2")},
		MagicDNSSuffix: "factory.internal",
		Self: &ipnstate.PeerStatus{
			ID: "nSelf", HostName: "worker-1", DNSName: "worker-1.factory.internal.", OS: "linux",
			UserID: 3, Tags: &tags, Online: true,
			TailscaleIPs: []netip.Addr{netip.MustParseAddr("100.64.0.2"), netip.MustParseAddr("fd7a:115c:a1e0::2")},
		},
		Peer: map[key.NodePublic]*ipnstate.PeerStatus{
			k1: {
				ID: "nAlice", HostName: "alice-laptop", DNSName: "alice-laptop.factory.internal.", OS: "macOS",
				UserID: 2, Online: true, Relay: "sf-p0-07", Active: true,
				TailscaleIPs: []netip.Addr{netip.MustParseAddr("100.64.0.1"), netip.MustParseAddr("fd7a:115c:a1e0::1")},
			},
			k2: {
				ID: "nWorker2", HostName: "worker-2", DNSName: "worker-2.factory.internal.", OS: "linux",
				UserID: 3, Tags: &tags, Online: true, CurAddr: "192.0.2.10:58042", Active: true,
				TailscaleIPs: []netip.Addr{netip.MustParseAddr("100.64.0.3"), netip.MustParseAddr("fd7a:115c:a1e0::3")},
			},
		},
		User: map[tailcfg.UserID]tailcfg.UserProfile{
			2: {ID: 2, LoginName: "alice", DisplayName: "Alice"},
			3: {ID: 3, LoginName: "tagged-devices", DisplayName: "Tagged Devices"},
		},
	}
}

func needsLoginStatus() *ipnstate.Status {
	return &ipnstate.Status{
		Version:      "1.104.7",
		BackendState: "NeedsLogin",
		Health:       []string{"not logged in"},
		Self:         &ipnstate.PeerStatus{ID: "", HostName: "worker-1"},
	}
}

func whoisAlice() *apitype.WhoIsResponse {
	return &apitype.WhoIsResponse{
		Node: &tailcfg.Node{
			ID: 1, StableID: "nAlice", Name: "alice-laptop.factory.internal.", User: 2,
			Addresses: []netip.Prefix{netip.MustParsePrefix("100.64.0.1/32"), netip.MustParsePrefix("fd7a:115c:a1e0::1/128")},
			Hostinfo:  (&tailcfg.Hostinfo{Hostname: "alice-laptop"}).View(),
		},
		UserProfile: &tailcfg.UserProfile{ID: 2, LoginName: "alice", DisplayName: "Alice"},
		CapMap: tailcfg.PeerCapMap{
			"agentrail.dev/cap/factory": {`{"role":"operator"}`},
		},
	}
}

func whoisWorker2() *apitype.WhoIsResponse {
	return &apitype.WhoIsResponse{
		Node: &tailcfg.Node{
			ID: 3, StableID: "nWorker2", Name: "worker-2.factory.internal.", User: 3,
			Tags:      []string{"tag:worker"},
			Addresses: []netip.Prefix{netip.MustParsePrefix("100.64.0.3/32"), netip.MustParsePrefix("fd7a:115c:a1e0::3/128")},
			Hostinfo:  (&tailcfg.Hostinfo{Hostname: "worker-2"}).View(),
		},
		UserProfile: &tailcfg.UserProfile{ID: 3, LoginName: "tagged-devices", DisplayName: "Tagged Devices"},
		CapMap: tailcfg.PeerCapMap{
			"agentrail.dev/cap/factory": {`{"role":"worker"}`},
		},
	}
}

func eventually(cond func() bool) error {
	for i := 0; i < 200; i++ {
		if cond() {
			return nil
		}
		time.Sleep(10 * time.Millisecond)
	}
	return fmt.Errorf("condition not met")
}
