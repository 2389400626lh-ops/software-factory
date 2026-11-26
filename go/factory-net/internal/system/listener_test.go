//go:build (darwin && !ios) || (linux && !android)

package system

import (
	"net"
	"net/netip"
	"testing"
)

func TestListenOnInterface(t *testing.T) {
	ifaces, err := net.Interfaces()
	if err != nil {
		t.Fatal(err)
	}
	var loopback net.Interface
	for _, iface := range ifaces {
		if iface.Flags&net.FlagLoopback != 0 {
			loopback = iface
			break
		}
	}
	if loopback.Index == 0 {
		t.Fatal("missing loopback interface")
	}
	// Exercise the kernel socket options without touching the host's
	// Tailscale configuration or assigning synthetic IPs to an interface.
	missing := net.Interface{Index: 1<<30 - 1, Name: "sf-no-such-if"}
	for _, host := range []string{"127.0.0.1", "::1"} {
		t.Run(host, func(t *testing.T) {
			ip := netip.MustParseAddr(host)
			ln, err := listenOnInterface(t.Context(), loopback, ip, "0")
			if err != nil {
				t.Fatal(err)
			}
			defer ln.Close()
			if got := ln.Addr().(*net.TCPAddr).AddrPort().Addr(); got != ip {
				t.Fatalf("bound to %s, want %s", got, ip)
			}
			if ln, err := listenOnInterface(t.Context(), missing, ip, "0"); err == nil {
				ln.Close()
				t.Fatal("opened a listener after interface binding failed")
			}
		})
	}
}
