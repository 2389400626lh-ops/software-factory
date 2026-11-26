package system

import (
	"context"
	"errors"
	"fmt"
	"net"
	"net/netip"
	"syscall"
)

// LocalAPI reports the daemon's addresses but not the interface name. Match
// the exact local address, including on hosts that rename the tunnel.
func tunnelInterface(ip netip.Addr) (net.Interface, error) {
	ifaces, err := net.Interfaces()
	if err != nil {
		return net.Interface{}, fmt.Errorf("enumerate interfaces for system Tailscale: %w", err)
	}
	var match net.Interface
	for _, iface := range ifaces {
		addrs, err := iface.Addrs()
		if err != nil {
			return net.Interface{}, fmt.Errorf("read interface addresses for system Tailscale: %w", err)
		}
		for _, addr := range addrs {
			prefix, err := netip.ParsePrefix(addr.String())
			if err != nil || prefix.Addr().Unmap() != ip {
				continue
			}
			if match.Index != 0 && match.Index != iface.Index {
				return net.Interface{}, errors.New("system tailnet address is assigned to multiple interfaces")
			}
			match = iface
		}
	}
	if match.Flags&(net.FlagUp|net.FlagPointToPoint) != net.FlagUp|net.FlagPointToPoint {
		return net.Interface{}, errors.New("system tailnet address has no tunnel interface")
	}
	return match, nil
}

func listenOnInterface(ctx context.Context, iface net.Interface, ip netip.Addr, port string) (net.Listener, error) {
	network := "tcp4"
	if ip.Is6() {
		network = "tcp6"
	}
	lc := net.ListenConfig{
		Control: func(_, _ string, conn syscall.RawConn) error {
			var bindErr error
			if err := conn.Control(func(fd uintptr) {
				bindErr = bindInterface(int(fd), iface, ip.Is6())
			}); err != nil {
				return err
			}
			return bindErr
		},
	}
	return lc.Listen(ctx, network, net.JoinHostPort(ip.String(), port))
}
