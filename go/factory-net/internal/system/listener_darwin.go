//go:build darwin && !ios

package system

import (
	"net"
	"syscall"
)

const interfaceBindingSupported = true

func bindInterface(fd int, iface net.Interface, ipv6 bool) error {
	if ipv6 {
		return syscall.SetsockoptInt(fd, syscall.IPPROTO_IPV6, syscall.IPV6_BOUND_IF, iface.Index)
	}
	return syscall.SetsockoptInt(fd, syscall.IPPROTO_IP, syscall.IP_BOUND_IF, iface.Index)
}
