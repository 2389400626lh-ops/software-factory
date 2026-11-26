package gateway

import (
	"context"
	"errors"
	"io"
	"net"
	"net/http"
	"net/netip"
	"regexp"
	"strconv"
	"strings"
	"time"
)

const defaultConnectPort = "443"

type domainRule struct {
	name, port string
	wildcard   bool
}

type connectPolicy struct {
	domains []domainRule
	cidrs   []netip.Prefix
}

var label = regexp.MustCompile("^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$")

func domain(s string) bool {
	if len(s) > 253 || s == "" || strings.Trim(s, "0123456789.") == "" {
		return false
	}
	for _, part := range strings.Split(s, ".") {
		if !label.MatchString(part) {
			return false
		}
	}
	return true
}

func validPort(s string) bool {
	n, err := strconv.Atoi(s)
	return err == nil && n > 0 && n <= 65535 && strconv.Itoa(n) == s
}

func parsePolicy(allow []string) (connectPolicy, error) {
	var p connectPolicy
	for _, entry := range allow {
		if block, err := netip.ParsePrefix(entry); err == nil {
			p.cidrs = append(p.cidrs, block)
			continue
		}
		name, port, hasPort := strings.Cut(strings.ToLower(entry), ":")
		name, wildcard := strings.CutPrefix(name, "*.")
		if !domain(name) || (hasPort && !validPort(port)) {
			return p, errors.New("invalid CONNECT rule")
		}
		if !hasPort {
			port = defaultConnectPort
		}
		p.domains = append(p.domains, domainRule{name, port, wildcard})
	}
	return p, nil
}

// Exclude non-public ranges that Go's IsGlobalUnicast and IsPrivate do not
// exclude. IPv6 tunnels/translation can embed an otherwise prohibited IPv4.
var excluded = []netip.Prefix{
	netip.MustParsePrefix("0.0.0.0/8"), netip.MustParsePrefix("100.64.0.0/10"),
	netip.MustParsePrefix("192.0.0.0/24"), netip.MustParsePrefix("192.0.2.0/24"),
	netip.MustParsePrefix("192.88.99.0/24"), netip.MustParsePrefix("198.18.0.0/15"),
	netip.MustParsePrefix("198.51.100.0/24"), netip.MustParsePrefix("203.0.113.0/24"),
	netip.MustParsePrefix("240.0.0.0/4"), netip.MustParsePrefix("2001::/23"),
	netip.MustParsePrefix("2001:db8::/32"), netip.MustParsePrefix("2002::/16"),
}

func public(ip netip.Addr) bool {
	ip = ip.Unmap()
	if !ip.IsGlobalUnicast() || ip.IsPrivate() || ip.Zone() != "" {
		return false
	}
	if ip.Is6() && !netip.MustParsePrefix("2000::/3").Contains(ip) {
		return false
	}
	for _, block := range excluded {
		if block.Contains(ip) {
			return false
		}
	}
	return true
}

type lookupFunc func(context.Context, string, string) ([]netip.Addr, error)
type dialFunc func(context.Context, string, string) (net.Conn, error)

func (p connectPolicy) destinations(ctx context.Context, authority string, lookup lookupFunc) []string {
	host, port, err := net.SplitHostPort(authority)
	if err != nil || !validPort(port) {
		return nil
	}
	if ip, err := netip.ParseAddr(host); err == nil {
		ip = ip.Unmap()
		if port == defaultConnectPort && public(ip) {
			for _, cidr := range p.cidrs {
				if cidr.Contains(ip) {
					return []string{net.JoinHostPort(ip.String(), port)}
				}
			}
		}
		return nil
	}
	host = strings.TrimSuffix(strings.ToLower(host), ".")
	if !domain(host) || strings.HasPrefix(authority, "[") {
		return nil
	}
	for _, rule := range p.domains {
		if port != rule.port {
			continue
		}
		if (!rule.wildcard && host == rule.name) || (rule.wildcard && strings.HasSuffix(host, "."+rule.name)) {
			ips, err := lookup(ctx, "ip", host+".")
			if err != nil || len(ips) == 0 {
				return nil
			}
			addresses := make([]string, 0, len(ips))
			for _, ip := range ips {
				if !public(ip) {
					return nil
				}
				addresses = append(addresses, net.JoinHostPort(ip.Unmap().String(), port))
			}
			return addresses
		}
	}
	return nil
}

// Divide the remaining time so one unresponsive address cannot consume the
// entire connection budget before the next address is tried.
func dialVetted(ctx context.Context, dial dialFunc, addresses []string) net.Conn {
	deadline, _ := ctx.Deadline()
	for i, address := range addresses {
		if ctx.Err() != nil {
			break
		}
		budget := time.Until(deadline) / time.Duration(len(addresses)-i)
		attempt, cancel := context.WithTimeout(ctx, budget)
		conn, err := dial(attempt, "tcp", address)
		cancel()
		if err == nil {
			return conn
		}
	}
	return nil
}

func (p connectPolicy) handler(lookup lookupFunc, dial dialFunc) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
		if req.Method != http.MethodConnect || req.RequestURI != req.Host || req.ContentLength != 0 || len(req.TransferEncoding) != 0 {
			http.Error(w, "factory: egress denied", http.StatusForbidden)
			return
		}
		ctx, cancel := context.WithTimeout(req.Context(), 10*time.Second)
		defer cancel()
		addresses := p.destinations(ctx, req.Host, lookup)
		if len(addresses) == 0 {
			http.Error(w, "factory: egress denied", http.StatusForbidden)
			return
		}
		up := dialVetted(ctx, dial, addresses)
		if up == nil {
			http.Error(w, "factory: connection failed", http.StatusBadGateway)
			return
		}
		defer up.Close()
		client, buf, err := http.NewResponseController(w).Hijack()
		if err != nil {
			return
		}
		defer client.Close()
		if _, err = buf.WriteString("HTTP/1.1 200 Connection Established\r\n\r\n"); err != nil || buf.Flush() != nil {
			return
		}
		done := make(chan struct{})
		go func() {
			defer close(done)
			io.Copy(up, buf.Reader)
			if tcp, ok := up.(*net.TCPConn); ok {
				tcp.CloseWrite()
			}
		}()
		io.Copy(client, up)
		client.Close()
		up.Close()
		<-done
	})
}
