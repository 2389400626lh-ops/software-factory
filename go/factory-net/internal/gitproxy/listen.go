package gitproxy

import (
	"context"
	"errors"
	"io"
	"log"
	"net"
	"net/http"
	"net/netip"
	"runtime"
	"strconv"
	"sync"
	"time"
)

type Config struct {
	Port int
	// Linux bridge address, normally detected on docker0.
	DockerGateway string
	MaxPackBytes  int64
}

type Proxy struct {
	registry
	ctx          context.Context
	cancel       context.CancelFunc
	config       Config
	client       *http.Client
	receiveSlots chan struct{}
	listenMu     sync.Mutex
	server       *http.Server
	bridge       *http.Server
	loopAddr     string
	bridgeAddr   string
}

func Start(config Config) (*Proxy, error) {
	if config.Port < 0 || config.Port > 65535 || config.MaxPackBytes < 0 || config.MaxPackBytes > 1<<30 {
		return nil, errors.New("invalid git port or pack limit")
	}
	if config.DockerGateway != "" {
		ip, err := netip.ParseAddr(config.DockerGateway)
		if err != nil || !ip.Is4() || !ip.IsPrivate() {
			return nil, errors.New("git docker gateway must be a private IPv4 address")
		}
	}
	if config.MaxPackBytes == 0 {
		config.MaxPackBytes = 32 << 20
	}
	ctx, cancel := context.WithCancel(context.Background())
	transport := http.DefaultTransport.(*http.Transport).Clone()
	// The only recipient of the Basic credential is the configured origin.
	transport.Proxy = nil
	transport.DisableCompression = true
	p := &Proxy{ctx: ctx, cancel: cancel, config: config, registry: registry{sessions: map[string]*session{}, attempts: map[attempt]*session{}}, receiveSlots: make(chan struct{}, 4),
		client: &http.Client{Transport: transport, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}}
	server, addr, err := p.listen("127.0.0.1", false)
	if err != nil {
		cancel()
		return nil, err
	}
	p.server, p.loopAddr = server, addr
	return p, nil
}

func (p *Proxy) listen(host string, bridge bool) (*http.Server, string, error) {
	ln, err := net.Listen("tcp4", net.JoinHostPort(host, strconv.Itoa(p.config.Port)))
	if err != nil {
		return nil, "", err
	}
	server := &http.Server{Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { p.serve(w, r, bridge) }),
		ReadHeaderTimeout: 10 * time.Second, ReadTimeout: 5 * time.Minute, IdleTimeout: time.Minute,
		// Even a net/http panic log must never include the capability URL.
		ErrorLog: log.New(io.Discard, "", 0)}
	go server.Serve(ln)
	return server, ln.Addr().String(), nil
}

func (p *Proxy) address(reach string) (string, error) {
	if reach == "loopback" {
		return p.loopAddr, nil
	}
	if runtime.GOOS == "darwin" {
		_, port, _ := net.SplitHostPort(p.loopAddr)
		return net.JoinHostPort("host.docker.internal", port), nil
	}
	p.listenMu.Lock()
	defer p.listenMu.Unlock()
	if p.ctx.Err() != nil {
		return "", ErrMissing
	}
	if p.bridge == nil {
		host := p.config.DockerGateway
		if host == "" {
			iface, err := net.InterfaceByName("docker0")
			if err != nil {
				return "", ErrDocker
			}
			addrs, err := iface.Addrs()
			if err != nil {
				return "", ErrDocker
			}
			for _, addr := range addrs {
				if prefix, err := netip.ParsePrefix(addr.String()); err == nil && prefix.Addr().Is4() && prefix.Addr().IsPrivate() {
					host = prefix.Addr().String()
					break
				}
			}
		}
		if host == "" {
			return "", ErrDocker
		}
		server, addr, err := p.listen(host, true)
		if err != nil {
			return "", ErrDocker
		}
		p.bridge, p.bridgeAddr = server, addr
	}
	return p.bridgeAddr, nil
}

func (p *Proxy) Close() {
	p.cancel()
	p.mu.Lock()
	for id, timer := range p.revoked {
		timer.Stop()
		delete(p.revoked, id)
	}
	p.mu.Unlock()
	p.listenMu.Lock()
	defer p.listenMu.Unlock()
	p.server.Close()
	if p.bridge != nil {
		p.bridge.Close()
	}
	p.client.CloseIdleConnections()
}

func (p *Proxy) Port() int {
	_, port, _ := net.SplitHostPort(p.loopAddr)
	n, _ := strconv.Atoi(port)
	return n
}
