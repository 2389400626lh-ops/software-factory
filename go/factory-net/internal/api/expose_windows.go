//go:build windows

package api

import "os"

// ownedByUser cannot prove ownership from a Windows FileInfo, which carries
// no owner SID, so private socket exposure fails closed on Windows.
func ownedByUser(os.FileInfo) bool {
	return false
}
