package system

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net"
	"net/http"
	"net/netip"
	"os"
	"path/filepath"
	"testing"

	"tailscale.com/ipn/ipnstate"
)

func TestDetectLocalAPI(t *testing.T) {
	if !interfaceBindingSupported {
		_, err := Detect(t.Context(), "")
		if err == nil || err.Error() != "system Tailscale interface binding is unsupported on this platform; use the embedded backend" {
			t.Fatalf("unsupported platform: %v", err)
		}
		return
	}
	dir, err := os.MkdirTemp("/tmp", "fns-")
	if err != nil {
		t.Fatal(err)
	}
	defer os.RemoveAll(dir)
	socket := filepath.Join(dir, "local.sock")
	if _, err := Detect(t.Context(), socket); err == nil {
		t.Fatal("missing daemon detected")
	}
	ln, err := net.Listen("unix", socket)
	if err != nil {
		t.Fatal(err)
	}
	status := make(chan string, 1)
	srv := &http.Server{Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/localapi/v0/status":
			_ = json.NewEncoder(w).Encode(ipnstate.Status{BackendState: <-status})
		case "/localapi/v0/whois":
			if r.URL.Query().Get("addr") != "100.64.0.1:42" {
				t.Error("missing remote address")
			}
			_, _ = w.Write([]byte(`{"Node":{"StableID":"test-node"}}`))
		case "/localapi/v0/dial":
			if r.Header.Get("Dial-Host") == "100.64.0.2" {
				w.Header().Set("Dial-Self", "true")
				w.Header().Set("Dial-Addr", "127.0.0.1:80")
				return
			}
			if r.Header.Get("Dial-Host") != "100.64.0.1" || r.Header.Get("Dial-Port") != "80" {
				t.Error("incorrect dial target")
			}
			conn, buf, err := w.(http.Hijacker).Hijack()
			if err != nil {
				t.Error(err)
				return
			}
			defer conn.Close()
			_, _ = buf.WriteString("HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: ts-dial\r\n\r\ntest")
			_ = buf.Flush()
		default:
			http.NotFound(w, r)
		}
	})}
	defer srv.Close()
	go srv.Serve(ln)
	status <- "Stopped"
	if _, err := Detect(t.Context(), socket); err == nil {
		t.Fatal("stopped daemon detected")
	}
	status <- "Running"
	n, err := Detect(t.Context(), socket)
	if err != nil {
		t.Fatal(err)
	}
	who, err := n.WhoIs(t.Context(), "100.64.0.1:42")
	if err != nil || who.Node.StableID != "test-node" {
		t.Fatalf("WhoIs: %v, %v", who, err)
	}
	if _, err := n.Dial(context.Background(), "127.0.0.1:80"); err == nil {
		t.Fatal("accepted a non-tailnet dial")
	}
	if _, err := n.Dial(t.Context(), "100.64.0.2:80"); err == nil {
		t.Fatal("accepted a host-network fallback")
	}
	conn, err := n.Dial(t.Context(), "100.64.0.1:80")
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	payload, err := io.ReadAll(conn)
	if err != nil || string(payload) != "test" {
		t.Fatalf("tailnet dial: %v, %q", err, payload)
	}
}

func TestListenWithLocalAPI(t *testing.T) {
	if !interfaceBindingSupported {
		t.Skip("system Tailscale interface binding unavailable")
	}
	// Use a short Unix path, since macOS limits sockaddr_un to 104 bytes.
	dir, err := os.MkdirTemp("/tmp", "fns-")
	if err != nil {
		t.Fatal(err)
	}
	defer os.RemoveAll(dir)
	socket := filepath.Join(dir, "local.sock")
	ln, err := net.Listen("unix", socket)
	if err != nil {
		t.Fatal(err)
	}
	status := make(chan ipnstate.Status, 1)
	srv := &http.Server{Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/localapi/v0/status" {
			http.NotFound(w, r)
			return
		}
		_ = json.NewEncoder(w).Encode(<-status)
	})}
	defer srv.Close()
	go srv.Serve(ln)

	st := ipnstate.Status{BackendState: "Running", TailscaleIPs: []netip.Addr{netip.MustParseAddr("100.100.100.100")}}
	status <- st
	n, err := Detect(t.Context(), socket)
	if err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct {
		addr string
		tun  bool
		want string
	}{
		{"127.0.0.1:0", true, "system listener requires :port"},
		{":0", false, "system Tailscale is running without a kernel tunnel"},
		{":0", true, "system tailnet address has no tunnel interface"},
	} {
		st.TUN = tc.tun
		status <- st
		listener, err := n.Listen(tc.addr)
		if err == nil {
			listener.Close()
			t.Fatalf("unexpected listener for %q", tc.addr)
		}
		if err.Error() != tc.want {
			t.Fatalf("Listen(%q): %v, want %q", tc.addr, err, tc.want)
		}
	}
}

type queuedListener struct {
	net.Listener
	conns []net.Conn
}

func (l *queuedListener) Accept() (net.Conn, error) {
	if len(l.conns) == 0 {
		return nil, net.ErrClosed
	}
	conn := l.conns[0]
	l.conns = l.conns[1:]
	return conn, nil
}

type testPeerConn struct {
	net.Conn
	ip     string
	closed bool
}

func (c *testPeerConn) RemoteAddr() net.Addr {
	return &net.TCPAddr{IP: net.ParseIP(c.ip), Port: 1234}
}

func (c *testPeerConn) Close() error {
	c.closed = true
	return nil
}

func TestPeerListener(t *testing.T) {
	lan := &testPeerConn{ip: "192.168.0.1"}
	self4 := &testPeerConn{ip: "::ffff:100.64.0.1"}
	self6 := &testPeerConn{ip: "fd7a:115c:a1e0::1"}
	peer4 := &testPeerConn{ip: "100.64.0.2"}
	peer6 := &testPeerConn{ip: "fd7a:115c:a1e0::2"}
	ln := &peerListener{
		Listener: &queuedListener{conns: []net.Conn{lan, self4, self6, peer4, peer6}},
		self:     []netip.Addr{netip.MustParseAddr("100.64.0.1"), netip.MustParseAddr("fd7a:115c:a1e0::1")},
	}
	for _, want := range []*testPeerConn{peer4, peer6} {
		if got, err := ln.Accept(); err != nil || got != want || want.closed {
			t.Fatalf("peer %s was not accepted: %v", want.ip, err)
		}
	}
	if !lan.closed || !self4.closed || !self6.closed {
		t.Fatal("listener did not close all refused connections")
	}
	if _, err := ln.Accept(); !errors.Is(err, net.ErrClosed) {
		t.Fatalf("listener did not propagate Accept error: %v", err)
	}
}
