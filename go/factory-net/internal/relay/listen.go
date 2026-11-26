package relay

import (
	"errors"
	"net"
	"net/netip"
	"os"
	"path/filepath"
	"runtime"
	"strings"
)

type Endpoints struct {
	Loopback string `json:"loopback"`
	Docker   string `json:"docker,omitempty"`
}

// Listen binds loopback and, on Linux, the nominated Docker bridge. When
// it exists, docker0 is the default. Docker Desktop uses its host gateway.
func Listen(port int, bridge string) ([]net.Listener, Endpoints, error) {
	addr, err := dockerAddress(bridge)
	if err != nil {
		return nil, Endpoints{}, err
	}
	ln, err := net.ListenTCP("tcp4", &net.TCPAddr{IP: net.IPv4(127, 0, 0, 1), Port: port})
	if err != nil {
		return nil, Endpoints{}, err
	}
	ready := Endpoints{Loopback: "http://" + ln.Addr().String()}
	bound := ln.Addr().(*net.TCPAddr).Port
	if runtime.GOOS == "darwin" {
		_, p, _ := net.SplitHostPort(ln.Addr().String())
		ready.Docker = "http://" + net.JoinHostPort("host.docker.internal", p)
	}
	if !addr.IsValid() {
		return []net.Listener{ln}, ready, nil
	}
	docker, err := net.ListenTCP("tcp4", &net.TCPAddr{IP: addr.AsSlice(), Port: bound})
	if err != nil {
		_ = ln.Close()
		return nil, Endpoints{}, err
	}
	ready.Docker = "http://" + docker.Addr().String()
	return []net.Listener{ln, docker}, ready, nil
}

func dockerAddress(name string) (netip.Addr, error) {
	if runtime.GOOS != "linux" {
		if name != "" {
			return netip.Addr{}, errors.New("Docker bridge selection is only available on Linux")
		}
		return netip.Addr{}, nil
	}
	auto := name == ""
	if auto {
		name = "docker0"
	}
	if strings.ContainsAny(name, "/\\") || name == "." || name == ".." {
		return netip.Addr{}, errors.New("invalid Docker bridge interface name")
	}
	if auto {
		if _, err := os.Stat(filepath.Join("/sys/class/net", name)); errors.Is(err, os.ErrNotExist) {
			return netip.Addr{}, nil
		}
	}
	if info, err := os.Stat(filepath.Join("/sys/class/net", name, "bridge")); err != nil || !info.IsDir() {
		return netip.Addr{}, errors.New("Docker bridge must name a Linux bridge interface")
	}
	iface, err := net.InterfaceByName(name)
	if err != nil {
		return netip.Addr{}, err
	}
	addrs, err := iface.Addrs()
	if err != nil {
		return netip.Addr{}, err
	}
	for _, addr := range addrs {
		if p, err := netip.ParsePrefix(addr.String()); err == nil && p.Addr().Is4() && p.Addr().IsPrivate() {
			return p.Addr(), nil
		}
	}
	return netip.Addr{}, errors.New("Docker bridge has no private IPv4 address")
}
