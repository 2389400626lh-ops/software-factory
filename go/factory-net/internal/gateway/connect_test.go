// Synthetic DNS answers and TCP peers for ADR-0005's CONNECT egress policy.
package gateway

import (
	"bufio"
	"context"
	"errors"
	"io"
	"net"
	"net/http/httptest"
	"net/netip"
	"strings"
	"testing"
	"time"
)

func TestConnectPolicy(t *testing.T) {
	p, err := parsePolicy([]string{"artifact.example", "*.ci.example:443", "a.ci.example:8443", "8.8.4.0/24", "2606:4700::/32", "127.0.0.0/8", "fe80::/10"})
	if err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct{ authority, want string }{
		{"ARTIFACT.example.:443", "8.8.8.8:443"}, {"artifact.example:8443", ""},
		{"a.ci.example:8443", "8.8.8.8:8443"}, {"8.8.4.2:8443", ""},
		{"a.b.ci.example:443", "8.8.8.8:443"},
		{"a.ci.example:444", ""}, {"ci.example:443", ""}, {"badci.example:443", ""},
		{"8.8.4.2:443", "8.8.4.2:443"}, {"8.8.8.8:80", ""},
		{"[2606:4700::1]:443", "[2606:4700::1]:443"}, {"[2606:4701::1]:443", ""},
		{"[::ffff:127.0.0.1]:443", ""}, {"[fe80::1%lo]:443", ""},
		{"artifact.example:0", ""}, {"artifact.example:65536", ""},
	} {
		t.Run(tc.authority, func(t *testing.T) {
			lookup := func(_ context.Context, _, name string) ([]netip.Addr, error) {
				if name != "artifact.example." && name != "a.b.ci.example." && name != "a.ci.example." {
					t.Fatal("unexpected DNS lookup")
				}
				return []netip.Addr{netip.MustParseAddr("8.8.8.8")}, nil
			}
			addresses := p.destinations(t.Context(), tc.authority, lookup)
			if tc.want == "" && len(addresses) == 0 {
				return
			}
			if len(addresses) != 1 || addresses[0] != tc.want {
				t.Fatalf("got %q, want %q", addresses, tc.want)
			}
		})
	}
}

func TestDNSChangeBetweenConnections(t *testing.T) {
	p, err := parsePolicy([]string{"artifacts.example"})
	if err != nil {
		t.Fatal(err)
	}
	for _, unsafe := range []string{"10.1.2.3", "169.254.1.2", "127.0.0.1", "::1", "fe80::1", "fd00::1", "::ffff:192.168.1.1", "64:ff9b::7f00:1",
		"100.64.0.1", "198.18.0.1", "2002::1", "2001::1"} {
		t.Run(unsafe, func(t *testing.T) {
			calls := 0
			lookup := func(context.Context, string, string) ([]netip.Addr, error) {
				calls++
				ips := []netip.Addr{netip.MustParseAddr("8.8.8.8")}
				if calls > 1 {
					ips = append(ips, netip.MustParseAddr(unsafe))
				}
				return ips, nil
			}
			for i := 0; i < 2; i++ {
				addresses := p.destinations(t.Context(), "artifacts.example:443", lookup)
				if (i == 0 && (len(addresses) != 1 || addresses[0] != "8.8.8.8:443")) ||
					(i == 1 && len(addresses) != 0) {
					t.Fatal("unexpected DNS decision")
				}
			}
		})
	}
}

func TestConnectTunnel(t *testing.T) {
	p, err := parsePolicy([]string{"artifacts.example:443"})
	if err != nil {
		t.Fatal(err)
	}
	lookup := func(context.Context, string, string) ([]netip.Addr, error) {
		return []netip.Addr{netip.MustParseAddr("2606:4700::1"), netip.MustParseAddr("8.8.8.8")}, nil
	}
	attempts := 0
	dial := func(_ context.Context, network, address string) (net.Conn, error) {
		attempts++
		if attempts == 1 && network == "tcp" && address == "[2606:4700::1]:443" {
			return nil, errors.New("test: first address unreachable")
		}
		if attempts != 2 || network != "tcp" || address != "8.8.8.8:443" {
			t.Errorf("unexpected dial %d to %q over %q", attempts, address, network)
			return nil, errors.New("test: unexpected dial")
		}
		a, b := net.Pipe()
		go func() {
			defer b.Close()
			var buf [4]byte
			if _, err := io.ReadFull(b, buf[:]); err == nil {
				b.Write(buf[:])
			}
		}()
		return a, nil
	}
	server := httptest.NewServer(p.handler(lookup, dial))
	defer server.Close()
	c, err := net.Dial("tcp", server.Listener.Addr().String())
	if err != nil {
		t.Fatal(err)
	}
	defer c.Close()
	c.SetDeadline(time.Now().Add(5 * time.Second))
	io.WriteString(c, "CONNECT artifacts.example:443 HTTP/1.1\r\nHost: artifacts.example:443\r\n\r\nping")
	reader := bufio.NewReader(c)
	status, err := reader.ReadString('\n')
	if err != nil || !strings.HasPrefix(status, "HTTP/1.1 200 ") {
		t.Fatalf("tunnel status %q", status)
	}
	blank, _ := reader.ReadString('\n')
	data, err := io.ReadAll(reader)
	if err != nil || blank != "\r\n" || string(data) != "ping" {
		t.Fatal("tunnel did not relay buffered bytes")
	}
}
