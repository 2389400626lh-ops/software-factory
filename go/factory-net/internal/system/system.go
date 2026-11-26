// Package system adapts the already-running Tailscale daemon to factory-net.
package system

import (
	"context"
	"crypto/tls"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptrace"
	"net/netip"
	"strconv"
	"time"

	"github.com/agentrail-co/software-factory/go/factory-net/internal/api"
	"tailscale.com/client/local"
	"tailscale.com/client/tailscale/apitype"
	"tailscale.com/ipn/ipnstate"
	"tailscale.com/net/netutil"
	"tailscale.com/net/tsaddr"
)

type Node struct {
	lc *local.Client
}

// Detect uses LocalAPI, since a socket file alone does not prove the daemon
// is running and joined. A named socket bypasses the macOS GUI fallback.
func Detect(ctx context.Context, socket string) (*Node, error) {
	ctx, cancel := context.WithTimeout(ctx, 2*time.Second)
	defer cancel()
	if !interfaceBindingSupported {
		return nil, errors.New("system Tailscale interface binding is unsupported on this platform; use the embedded backend")
	}
	n := &Node{lc: &local.Client{Socket: socket, UseSocketOnly: socket != "", OmitAuth: socket != ""}}
	if _, err := n.Up(ctx); err != nil {
		return nil, err
	}
	return n, nil
}

func (n *Node) Status(ctx context.Context) (*ipnstate.Status, error) {
	return n.lc.Status(ctx)
}

func (n *Node) Up(ctx context.Context) (*ipnstate.Status, error) {
	st, err := n.Status(ctx)
	if err != nil {
		return nil, fmt.Errorf("system LocalAPI: %w", err)
	}
	if st.BackendState != "Running" {
		return nil, fmt.Errorf("system Tailscale is %s", st.BackendState)
	}
	return st, nil
}

// Close leaves the system daemon and its login untouched.
func (n *Node) Close() error { return nil }

func (n *Node) ControlURL(ctx context.Context) string {
	ctx, cancel := context.WithTimeout(ctx, 2*time.Second)
	defer cancel()
	if p, err := n.lc.GetPrefs(ctx); err == nil {
		return p.ControlURL
	}
	return ""
}

func (n *Node) WhoIs(ctx context.Context, addr string) (*apitype.WhoIsResponse, error) {
	r, err := n.lc.WhoIs(ctx, addr)
	if errors.Is(err, local.ErrPeerNotFound) {
		return nil, api.ErrPeerNotFound
	}
	return r, err
}

func (n *Node) Dial(ctx context.Context, addr string) (net.Conn, error) {
	host, port, err := net.SplitHostPort(addr)
	if err != nil {
		return nil, err
	}
	ip, err := netip.ParseAddr(host)
	if err != nil || !tsaddr.IsTailscaleIP(ip) {
		return nil, errors.New("system Tailscale dial requires a tailnet IP")
	}
	p, err := strconv.ParseUint(port, 10, 16)
	if err != nil || p == 0 {
		return nil, errors.New("invalid tailnet TCP port")
	}
	// DialTCP would honor Dial-Self and fall back to the host network.
	// Accept only an upgraded stream through the daemon.
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, "http://"+apitype.LocalAPIHost+"/localapi/v0/dial", nil)
	if err != nil {
		return nil, err
	}
	req.Header.Set("Connection", "upgrade")
	req.Header.Set("Upgrade", "ts-dial")
	req.Header.Set("Dial-Host", ip.String())
	req.Header.Set("Dial-Port", strconv.FormatUint(p, 10))
	req.Header.Set("Dial-Network", "tcp")
	conns := make(chan net.Conn, 1)
	req = req.WithContext(httptrace.WithClientTrace(ctx, &httptrace.ClientTrace{
		GotConn: func(info httptrace.GotConnInfo) {
			select {
			case conns <- info.Conn:
			default:
				<-conns
				conns <- info.Conn
			}
		},
	}))
	res, err := n.lc.DoLocalRequest(req)
	if err != nil {
		return nil, err
	}
	if stream, ok := res.Body.(io.ReadWriteCloser); ok && res.StatusCode == http.StatusSwitchingProtocols && res.Header.Get("Upgrade") == "ts-dial" {
		select {
		case conn := <-conns:
			return netutil.NewAltReadWriteCloserConn(stream, conn), nil
		default:
		}
	}
	_ = res.Body.Close()
	return nil, fmt.Errorf("system LocalAPI did not open a tailnet stream (HTTP %d)", res.StatusCode)
}

func (n *Node) Listen(addr string) (net.Listener, error) {
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	st, err := n.Up(ctx)
	if err != nil {
		return nil, err
	}
	return n.listen(ctx, st, addr)
}

func (n *Node) ListenTLS(addr string) (net.Listener, error) {
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	st, err := n.Up(ctx)
	if err != nil {
		return nil, err
	}
	if len(st.CertDomains) == 0 {
		return nil, errors.New("system Tailscale has no certificate domains")
	}
	ln, err := n.listen(ctx, st, addr)
	if err != nil {
		return nil, err
	}
	return tls.NewListener(ln, &tls.Config{MinVersion: tls.VersionTLS12, GetCertificate: n.lc.GetCertificate}), nil
}

func (n *Node) listen(ctx context.Context, st *ipnstate.Status, addr string) (net.Listener, error) {
	host, port, err := net.SplitHostPort(addr)
	if err != nil || host != "" {
		return nil, errors.New("system listener requires :port")
	}
	if !st.TUN {
		return nil, errors.New("system Tailscale is running without a kernel tunnel")
	}
	// Prefer IPv4, falling back to IPv6 for IPv6-only nodes. Never fall
	// back to wildcard or loopback if the address is not locally bound.
	var bind netip.Addr
	for _, ip := range st.TailscaleIPs {
		if tsaddr.IsTailscaleIP(ip) && (!bind.IsValid() || ip.Is4()) {
			bind = ip
		}
		if bind.Is4() {
			break
		}
	}
	if !bind.IsValid() {
		return nil, errors.New("system Tailscale has no tailnet address")
	}
	iface, err := tunnelInterface(bind)
	if err != nil {
		return nil, err
	}
	ln, err := listenOnInterface(ctx, iface, bind, port)
	if err != nil {
		return nil, fmt.Errorf("bind system tailnet address: %w", err)
	}
	return &peerListener{Listener: ln, self: st.TailscaleIPs}, nil
}

// After the kernel checks the inbound interface, exclude the local node
// and non-tailnet addresses from caller identification.
type peerListener struct {
	net.Listener
	self []netip.Addr
}

func (l *peerListener) Accept() (net.Conn, error) {
	for {
		c, err := l.Listener.Accept()
		if err != nil {
			return nil, err
		}
		ip := c.RemoteAddr().(*net.TCPAddr).AddrPort().Addr().Unmap()
		if tsaddr.IsTailscaleIP(ip) && !isSelf(ip, l.self) {
			return c, nil
		}
		_ = c.Close()
	}
}

func isSelf(ip netip.Addr, self []netip.Addr) bool {
	for _, addr := range self {
		if addr.Unmap() == ip {
			return true
		}
	}
	return false
}
