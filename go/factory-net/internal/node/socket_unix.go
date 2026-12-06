//go:build !windows

package node

import (
	"net"
	"syscall"
)

// listenOwnerOnly creates the socket as 0600 from the start, so there is no
// window in which another user could connect.
func listenOwnerOnly(path string) (net.Listener, error) {
	old := syscall.Umask(0o177)
	ln, err := net.Listen("unix", path)
	syscall.Umask(old)
	if err != nil {
		return nil, err
	}
	return ln, nil
}
