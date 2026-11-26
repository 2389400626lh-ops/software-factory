//go:build (!darwin || ios) && (!linux || android)

package system

import (
	"errors"
	"net"
)

const interfaceBindingSupported = false

func bindInterface(_ int, _ net.Interface, _ bool) error {
	return errors.New("system Tailscale interface binding is unsupported on this platform")
}
