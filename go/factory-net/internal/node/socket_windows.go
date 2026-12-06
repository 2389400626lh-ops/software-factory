//go:build windows

package node

import "net"

// listenOwnerOnly listens on an AF_UNIX socket. Windows has no umask; the
// socket inherits the ACL of its directory, which callers keep under the
// user's own profile.
func listenOwnerOnly(path string) (net.Listener, error) {
	return net.Listen("unix", path)
}
