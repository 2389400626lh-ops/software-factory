// Package api is factory-net's local HTTP API, served on a Unix socket for
// the TypeScript side. The wire types here are the contract; packages/net
// mirrors them. They are deliberately our own shapes, not Tailscale's
// ipnstate/apitype structs, so a Tailscale upgrade can't change the contract.
package api

import "encoding/json"

// Status is the response of GET /status.
type Status struct {
	Backend string `json:"backend,omitempty"`
	// BackendState is Tailscale's backend state: NoState, NeedsLogin,
	// NeedsMachineAuth, Stopped, Starting or Running.
	BackendState string `json:"backendState"`
	// Version is factory-net's own version.
	Version string `json:"version"`
	// TailscaleVersion is the version of the embedded tailscale.com module.
	TailscaleVersion string `json:"tailscaleVersion"`
	// AuthURL is set while the node waits for interactive login.
	AuthURL        string     `json:"authURL,omitempty"`
	ControlURL     string     `json:"controlURL"`
	MagicDNSSuffix string     `json:"magicDNSSuffix,omitempty"`
	Self           *Node      `json:"self,omitempty"`
	Peers          []Node     `json:"peers"`
	CertDomains    []string   `json:"certDomains"`
	Health         []string   `json:"health"`
	Exposed        []Exposure `json:"exposed"`
}

// Node describes one machine on the tailnet.
type Node struct {
	ID           string   `json:"id"`
	DNSName      string   `json:"dnsName"`
	HostName     string   `json:"hostName"`
	OS           string   `json:"os,omitempty"`
	TailscaleIPs []string `json:"tailscaleIPs"`
	Tags         []string `json:"tags"`
	// User is the owner's login name. Empty for tagged nodes.
	User   string `json:"user,omitempty"`
	Online bool   `json:"online"`
	// Connection is how this node reaches the peer right now: "direct"
	// (peer-to-peer UDP), "relay" (through DERP) or "idle" (no recent
	// traffic). Empty on Self.
	Connection string `json:"connection,omitempty"`
}

// Identity kinds returned by WhoIs.
const (
	KindUser   = "user"   // a node owned by a person
	KindTagged = "tagged" // a tagged node (a worker); it has no user identity
)

// WhoIs is the response of GET /whois?addr=.
type WhoIs struct {
	Kind string    `json:"kind"`
	Node WhoIsNode `json:"node"`
	// User is nil for tagged nodes: a worker is not a person.
	User *User    `json:"user"`
	Tags []string `json:"tags"`
	// CapMap holds the app capabilities the caller was granted on this node,
	// keyed by capability name (e.g. "agentrail.dev/cap/factory"). Values are
	// opaque JSON from the tailnet policy.
	CapMap map[string][]json.RawMessage `json:"capMap"`
}

// WhoIsNode is the calling node.
type WhoIsNode struct {
	ID           string   `json:"id"`
	Name         string   `json:"name"`
	HostName     string   `json:"hostName"`
	TailscaleIPs []string `json:"tailscaleIPs"`
}

// User is a person on the tailnet.
type User struct {
	ID          string `json:"id"`
	LoginName   string `json:"loginName"`
	DisplayName string `json:"displayName"`
}

// TLS modes for an exposure.
const (
	// TLSNone serves plain HTTP inside the tailnet. WireGuard already
	// encrypts and authenticates every packet with the peers' node keys.
	TLSNone = "none"
	// TLSTailnetCert serves HTTPS with a certificate the control plane
	// issues for the node's MagicDNS name. Needs Tailscale's hosted control
	// plane with HTTPS enabled; Headscale doesn't issue certificates.
	TLSTailnetCert = "tailnet-cert"
	// TLSFiles serves HTTPS with an operator-provided PEM chain and key.
	TLSFiles = "files"
)

// CertificateFiles are absolute paths on factory-net's host.
type CertificateFiles struct {
	CertFile string `json:"certFile"`
	KeyFile  string `json:"keyFile"`
}

// ExposeRequest is the body of POST /expose.
type ExposeRequest struct {
	// Port is the tailnet TCP port to listen on.
	Port int `json:"port"`
	// Target is a loopback HTTP origin ("http://127.0.0.1:8080") or a Unix
	// socket ("unix:/path/to/sock") that serves the requests.
	Target string `json:"target"`
	// TLS is "none" (default), "tailnet-cert", or "files".
	TLS string `json:"tls,omitempty"`
	// TLSFiles supplies the PEM paths when TLS is "files".
	TLSFiles *CertificateFiles `json:"tlsFiles,omitempty"`
	// Private requires an owner-only Unix socket in an owner-only directory.
	Private bool `json:"private,omitempty"`
}

// Exposure is a local server reachable over the tailnet.
type Exposure struct {
	Port   int    `json:"port"`
	Target string `json:"target"`
	TLS    string `json:"tls"`
	// URL is how peers reach it, using the node's MagicDNS name.
	URL string `json:"url,omitempty"`
}

// ErrorBody is every non-2xx response.
type ErrorBody struct {
	Error ErrorDetail `json:"error"`
}

// ErrorDetail is a machine-readable code plus a message for people.
type ErrorDetail struct {
	Code    string `json:"code"`
	Message string `json:"message"`
}

// Error codes.
const (
	CodeBadRequest       = "bad_request"
	CodeNotFound         = "not_found"
	CodeMethodNotAllowed = "method_not_allowed"
	CodeConflict         = "conflict"
	CodeNotRunning       = "not_running"
	CodeUnauthenticated  = "unauthenticated"
	CodeForbidden        = "forbidden"
	CodeUnavailable      = "unavailable"
	CodeDialFailed       = "dial_failed"
	CodeInternal         = "internal"
)

// Headers factory-net sets on requests it forwards from the tailnet to an
// exposed local server. Incoming copies are always stripped first, so a
// peer can't spoof them.
const (
	// HeaderRemoteAddr is the caller's tailnet ip:port. Pass it to
	// GET /whois to learn who is calling.
	HeaderRemoteAddr = "Factory-Net-Remote-Addr"
	// HeaderError is set on every error factory-net itself returns, with
	// the error code. Responses proxied from a peer never carry it.
	HeaderError = "Factory-Net-Error"
	// HeaderPrefix marks every header factory-net owns.
	HeaderPrefix = "Factory-Net-"
)
