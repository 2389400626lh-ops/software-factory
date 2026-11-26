//go:build linux && !android

package system

import (
	"net"
	"syscall"
)

const interfaceBindingSupported = true

func bindInterface(fd int, iface net.Interface, _ bool) error {
	return syscall.BindToDevice(fd, iface.Name)
}
