// Synthetic DNS answers and TCP peers for ADR-0005's CONNECT egress policy.
package gateway

import (
	"bufio"
	"context"
	"io"
	"net"
	"net/http/httptest"
	"net/netip"
	"strings"
	"testing"
	"time"
)

func TestConnectPolicy(t *testing.T) {
	p, err := parsePolicy([]string{"artifact.example", "*.ci.example:443", "8.8.4.0/24", "2606:4700::/32", "127.0.0.0/8", "fe80::/10"})
	if err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct{ authority, want string }{
		{"ARTIFACT.example.:8443", "8.8.8.8:8443"},
		{"a.b.ci.example:443", "8.8.8.8:443"},
		{"a.ci.example:444", ""}, {"ci.example:443", ""}, {"badci.example:443", ""},
		{"8.8.4.2:443", "8.8.4.2:443"}, {"8.8.8.8:80", ""},
		{"[2606:4700::1]:443", "[2606:4700::1]:443"}, {"[2606:4701::1]:443", ""},
		{"[::ffff:127.0.0.1]:443", ""}, {"[fe80::1%lo]:443", ""},
		{"artifact.example:0", ""}, {"artifact.example:65536", ""},
	} {
		t.Run(tc.authority, func(t *testing.T) {
			lookup := func(_ context.Context, _, name string) ([]netip.Addr, error) {
				if name != "artifact.example." && name != "a.b.ci.example." {
					t.Fatal("unexpected DNS lookup")
				}
				return []netip.Addr{netip.MustParseAddr("8.8.8.8")}, nil
			}
			got, ok := p.destination(context.Background(), tc.authority, lookup)
			if got != tc.want || ok != (tc.want != "") {
				t.Fatalf("got %q, %v", got, ok)
			}
		})
	}
}

func TestDNSChangeBetweenConnections(t *testing.T) {
	p, err := parsePolicy([]string{"artifacts.example"})
	if err != nil {
		t.Fatal(err)
	}
	for _, unsafe := range []string{"10.1.2.3", "169.254.1.2", "127.0.0.1", "::1", "fe80::1", "fd00::1", "::ffff:192.168.1.1", "64:ff9b::7f00:1"} {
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
				address, ok := p.destination(context.Background(), "artifacts.example:443", lookup)
				if ok != (i == 0) || (ok && address != "8.8.8.8:443") {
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
		return []netip.Addr{netip.MustParseAddr("8.8.8.8")}, nil
	}
	dial := func(_ context.Context, network, address string) (net.Conn, error) {
		if network != "tcp" || address != "8.8.8.8:443" {
			t.Errorf("unexpected dial %q", address)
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
