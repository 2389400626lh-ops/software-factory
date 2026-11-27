// Package node wraps a tsnet.Server as the api.Tailnet the local API needs.
package node

import (
	"context"
	"errors"
	"fmt"
	"net"
	"os"
	"strings"

	"tailscale.com/client/local"
	"tailscale.com/client/tailscale/apitype"
	"tailscale.com/envknob"
	"tailscale.com/ipn/ipnstate"
	"tailscale.com/tsnet"

	"github.com/agentrail-co/software-factory/go/factory-net/internal/api"
)

// Options configures a node.
type Options struct {
	// ControlURL is the coordination server. Empty means Tailscale's hosted
	// control plane.
	ControlURL string
	StateDir   string
	Hostname   string
	Tags       []string
	// AuthKey enrolls the node the first time it starts. Ignored once the
	// state dir holds an enrolled node.
	AuthKey      string
	ClientSecret string
	Ephemeral    bool
	// Port is the UDP port for WireGuard. Zero picks one.
	Port uint16
	// Logf receives tsnet's verbose backend logs. Nil discards them.
	Logf func(format string, args ...any)
	// UserLogf receives tsnet's user-facing logs (login URL, state).
	UserLogf func(format string, args ...any)
	// UploadLogs sends tsnet's logs to Tailscale's log service. Off by
	// default: a self-hosted tailnet shouldn't phone home.
	UploadLogs bool
}

// Node is a running tsnet node.
type Node struct {
	srv *tsnet.Server
	lc  *local.Client
}

// Start starts the node. It returns once the backend is up, without waiting
// for the node to join the tailnet; poll Status for BackendState "Running".
func Start(o Options) (*Node, error) {
	if o.StateDir == "" || o.Hostname == "" {
		return nil, errors.New("state dir and hostname are required")
	}
	if o.ControlURL == "" {
		o.ControlURL = os.Getenv("TS_CONTROL_URL")
	}
	if o.AuthKey == "" {
		o.AuthKey = os.Getenv("TS_AUTHKEY")
		if o.AuthKey == "" {
			o.AuthKey = os.Getenv("TS_AUTH_KEY")
		}
	}
	if strings.HasPrefix(o.AuthKey, "tskey-client-") {
		return nil, errors.New("use the OAuth client secret input for OAuth enrollment")
	}
	if o.ClientSecret == "" {
		o.ClientSecret = os.Getenv("TS_CLIENT_SECRET")
	}
	secret, err := oauthSecret(o)
	if err != nil {
		return nil, err
	}
	if !o.UploadLogs {
		envknob.SetNoLogsNoSupport()
	}
	if err := os.MkdirAll(o.StateDir, 0o700); err != nil {
		return nil, fmt.Errorf("create state dir: %w", err)
	}
	userLogf := o.UserLogf
	if userLogf == nil {
		userLogf = func(string, ...any) {}
	}
	s := &tsnet.Server{
		Dir:           o.StateDir,
		Hostname:      o.Hostname,
		ControlURL:    o.ControlURL,
		AuthKey:       o.AuthKey,
		ClientSecret:  secret,
		AdvertiseTags: o.Tags,
		Ephemeral:     o.Ephemeral,
		Port:          o.Port,
		UserLogf:      userLogf,
	}
	if o.Logf != nil {
		s.Logf = o.Logf
	}
	if err := s.Start(); err != nil {
		if secret != "" {
			return nil, errors.New("start tsnet with hosted OAuth enrollment failed")
		}
		return nil, fmt.Errorf("start tsnet: %w", err)
	}
	tlc, err := s.LocalClient()
	if err != nil {
		_ = s.Close()
		return nil, fmt.Errorf("tsnet local client: %w", err)
	}
	// Same in-memory connection as tsnet's client, but with OmitAuth. tsnet's
	// own client looks up a LocalAPI token on every request; on macOS that
	// searches for a system Tailscale.app's token (possibly by running lsof),
	// costing ~20 ms per call, and sends that token to our in-process
	// LocalAPI, which doesn't need it.
	lc := &local.Client{Dial: tlc.Dial, OmitAuth: true}
	return &Node{srv: s, lc: lc}, nil
}

// Up blocks until the node is on the tailnet.
func (n *Node) Up(ctx context.Context) (*ipnstate.Status, error) { return n.srv.Up(ctx) }

// Close leaves the tailnet and stops the node.
func (n *Node) Close() error { return n.srv.Close() }

// Status implements api.Tailnet.
func (n *Node) Status(ctx context.Context) (*ipnstate.Status, error) { return n.lc.Status(ctx) }

// WhoIs implements api.Tailnet.
func (n *Node) WhoIs(ctx context.Context, addr string) (*apitype.WhoIsResponse, error) {
	r, err := n.lc.WhoIs(ctx, addr)
	if errors.Is(err, local.ErrPeerNotFound) {
		return nil, api.ErrPeerNotFound
	}
	return r, err
}

// Listen implements api.Tailnet.
func (n *Node) Listen(addr string) (net.Listener, error) { return n.srv.Listen("tcp", addr) }

// CertPair implements api.Tailnet.
func (n *Node) CertPair(ctx context.Context, domain string) ([]byte, []byte, error) {
	return n.lc.CertPair(ctx, domain)
}

// Dial implements api.Tailnet.
func (n *Node) Dial(ctx context.Context, addr string) (net.Conn, error) {
	return n.srv.Dial(ctx, "tcp", addr)
}
