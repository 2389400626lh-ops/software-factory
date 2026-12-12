package api

import (
	"context"
	"crypto/tls"
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/http/httputil"
	"net/netip"
	"net/url"
	"strconv"
	"strings"
	"time"

	"tailscale.com/ipn/ipnstate"
	"tailscale.com/net/tsaddr"
)

// outboundProxy serves /proxy/{scheme}/{hostport}/{rest...}: local clients
// call a tailnet peer through this node without an OS-level VPN. Only
// tailnet destinations are allowed, so it can't be used to reach the
// internet or the local network.
type outboundProxy struct {
	s  *Server
	rp *httputil.ReverseProxy
}

type proxyTargetKey struct{}

// proxyTarget is the resolved destination of one proxied request.
type proxyTarget struct {
	scheme  string
	host    string // MagicDNS name or IP, used for Host and TLS SNI
	port    string
	dialIP  netip.Addr
	path    string
	rawPath string
}

func newOutboundProxy(s *Server) *outboundProxy {
	p := &outboundProxy{s: s}
	tr := &http.Transport{
		DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
			t, _ := ctx.Value(proxyTargetKey{}).(*proxyTarget)
			if t == nil {
				return nil, errors.New("proxy: missing target")
			}
			ctx, cancel := context.WithTimeout(ctx, s.dialTimeout)
			defer cancel()
			return s.tn.Dial(ctx, net.JoinHostPort(t.dialIP.String(), t.port))
		},
		// Connections are keyed by URL host, which is the peer's name, so
		// pooling is per peer.
		MaxIdleConnsPerHost: 8,
		IdleConnTimeout:     60 * time.Second,
		TLSClientConfig:     &tls.Config{MinVersion: tls.VersionTLS12},
	}
	p.rp = &httputil.ReverseProxy{
		Transport: tr,
		Rewrite: func(pr *httputil.ProxyRequest) {
			t := pr.In.Context().Value(proxyTargetKey{}).(*proxyTarget)
			pr.Out.URL = &url.URL{
				Scheme:   t.scheme,
				Host:     net.JoinHostPort(t.host, t.port),
				Path:     t.path,
				RawPath:  t.rawPath,
				RawQuery: pr.In.URL.RawQuery,
			}
			pr.Out.Host = pr.Out.URL.Host
			stripOwnHeaders(pr.Out.Header)
		},
		// A peer must not be able to forge factory-net's own headers.
		ModifyResponse: func(res *http.Response) error {
			stripOwnHeaders(res.Header)
			return nil
		},
		ErrorHandler: func(w http.ResponseWriter, r *http.Request, err error) {
			t := r.Context().Value(proxyTargetKey{}).(*proxyTarget)
			s.logf("proxy: %s:%s: %v", t.host, t.port, err)
			writeError(w, http.StatusBadGateway, CodeDialFailed,
				fmt.Sprintf("could not reach %s:%s over the tailnet (refused by policy, offline, or not listening): %v", t.host, t.port, err))
		},
	}
	return p
}

func (p *outboundProxy) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	scheme := r.PathValue("scheme")
	if scheme != "http" && scheme != "https" {
		writeError(w, http.StatusBadRequest, CodeBadRequest, "scheme must be http or https: /proxy/http/<host>:<port>/<path>")
		return
	}
	host, port, err := splitHostPortDefault(r.PathValue("hostport"), scheme)
	if err != nil {
		writeError(w, http.StatusBadRequest, CodeBadRequest, err.Error())
		return
	}
	st, err := p.s.tn.Status(r.Context())
	if err != nil {
		writeError(w, http.StatusServiceUnavailable, CodeUnavailable, "tailscale status: "+err.Error())
		return
	}
	if st.BackendState != "Running" {
		writeError(w, http.StatusServiceUnavailable, CodeNotRunning, "node is not on the tailnet yet (backend state "+st.BackendState+")")
		return
	}
	name, ip, err := resolvePeer(st, host)
	if err != nil {
		writeAPIError(w, err)
		return
	}
	t := &proxyTarget{scheme: scheme, host: name, port: port, dialIP: ip, path: "/" + r.PathValue("rest")}
	if parts := strings.SplitN(r.URL.EscapedPath(), "/", 5); len(parts) == 5 {
		t.rawPath = "/" + parts[4]
	}
	_ = http.NewResponseController(w).EnableFullDuplex()
	p.rp.ServeHTTP(w, r.WithContext(context.WithValue(r.Context(), proxyTargetKey{}, t)))
}

func splitHostPortDefault(hp, scheme string) (host, port string, err error) {
	if hp == "" {
		return "", "", errors.New("missing host: /proxy/http/<host>:<port>/<path>")
	}
	host, port, err = net.SplitHostPort(hp)
	if err != nil {
		host = hp
		port = "80"
		if scheme == "https" {
			port = "443"
		}
	}
	if n, err := strconv.Atoi(port); err != nil || n < 1 || n > 65535 {
		return "", "", fmt.Errorf("invalid port %q", port)
	}
	return host, port, nil
}

// resolvePeer finds a tailnet peer by IP, full MagicDNS name or short
// hostname. It returns the name to present (Host header, TLS SNI) and the IP
// to dial. Non-tailnet addresses are refused.
func resolvePeer(st *ipnstate.Status, host string) (string, netip.Addr, error) {
	if ip, err := netip.ParseAddr(strings.Trim(host, "[]")); err == nil {
		if !tsaddr.IsTailscaleIP(ip) {
			return "", netip.Addr{}, &apiError{http.StatusForbidden, CodeForbidden, fmt.Sprintf("%s is not a tailnet address", ip)}
		}
		return ip.String(), ip, nil
	}
	want := strings.ToLower(strings.TrimSuffix(host, "."))
	for _, p := range st.Peer {
		full := strings.ToLower(strings.TrimSuffix(p.DNSName, "."))
		short, _, _ := strings.Cut(full, ".")
		if want != full && want != short {
			continue
		}
		for _, ip := range p.TailscaleIPs {
			if ip.Is4() {
				return full, ip, nil
			}
		}
		if len(p.TailscaleIPs) > 0 {
			return full, p.TailscaleIPs[0], nil
		}
	}
	return "", netip.Addr{}, &apiError{http.StatusNotFound, CodeNotFound, fmt.Sprintf("no tailnet peer named %q", host)}
}
