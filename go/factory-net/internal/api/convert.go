package api

import (
	"encoding/json"
	"net/netip"
	"slices"
	"strconv"
	"strings"

	"tailscale.com/client/tailscale/apitype"
	"tailscale.com/ipn/ipnstate"
)

// BuildInfo names the binary's versions, reported by GET /status.
type BuildInfo struct {
	Backend          string
	Version          string
	TailscaleVersion string
}

// StatusFrom maps Tailscale's status onto our wire type. Peers are sorted by
// DNS name so the output is stable.
func StatusFrom(st *ipnstate.Status, bi BuildInfo, controlURL string, exposed []Exposure) Status {
	out := Status{
		Backend:          bi.Backend,
		BackendState:     st.BackendState,
		Version:          bi.Version,
		TailscaleVersion: bi.TailscaleVersion,
		AuthURL:          st.AuthURL,
		ControlURL:       controlURL,
		MagicDNSSuffix:   st.MagicDNSSuffix,
		Peers:            []Node{},
		CertDomains:      nonNil(st.CertDomains),
		Health:           nonNil(st.Health),
		Exposed:          nonNil(exposed),
	}
	if st.Self != nil && st.BackendState == "Running" {
		n := nodeFrom(st, st.Self)
		out.Self = &n
	}
	for _, p := range st.Peer {
		n := nodeFrom(st, p)
		switch {
		case p.CurAddr != "":
			n.Connection = "direct"
		case p.Relay != "" && p.Active:
			n.Connection = "relay"
		default:
			n.Connection = "idle"
		}
		out.Peers = append(out.Peers, n)
	}
	slices.SortFunc(out.Peers, func(a, b Node) int { return strings.Compare(a.DNSName, b.DNSName) })
	return out
}

func nodeFrom(st *ipnstate.Status, p *ipnstate.PeerStatus) Node {
	n := Node{
		ID:           string(p.ID),
		DNSName:      strings.TrimSuffix(p.DNSName, "."),
		HostName:     p.HostName,
		OS:           p.OS,
		TailscaleIPs: addrStrings(p.TailscaleIPs),
		Tags:         []string{},
		Online:       p.Online,
	}
	if p.Tags != nil {
		n.Tags = p.Tags.AsSlice()
	}
	// Tagged nodes belong to a placeholder user; report no user for them.
	if len(n.Tags) == 0 {
		if u, ok := st.User[p.UserID]; ok {
			n.User = u.LoginName
		}
	}
	return n
}

// WhoIsFrom maps a WhoIs response. Tagged nodes carry no user identity.
func WhoIsFrom(r *apitype.WhoIsResponse) WhoIs {
	out := WhoIs{
		Kind:   KindUser,
		Tags:   []string{},
		CapMap: map[string][]json.RawMessage{},
	}
	if r.Node != nil {
		n := r.Node
		out.Node = WhoIsNode{
			ID:           string(n.StableID),
			Name:         strings.TrimSuffix(n.Name, "."),
			TailscaleIPs: []string{},
		}
		if n.Hostinfo.Valid() {
			out.Node.HostName = n.Hostinfo.Hostname()
		}
		for _, p := range n.Addresses {
			if p.IsSingleIP() {
				out.Node.TailscaleIPs = append(out.Node.TailscaleIPs, p.Addr().String())
			}
		}
		if len(n.Tags) > 0 {
			out.Kind = KindTagged
			out.Tags = slices.Clone(n.Tags)
		}
	}
	if out.Kind == KindUser && r.UserProfile != nil {
		out.User = &User{
			ID:          strconv.FormatInt(int64(r.UserProfile.ID), 10),
			LoginName:   r.UserProfile.LoginName,
			DisplayName: r.UserProfile.DisplayName,
		}
	}
	for k, vs := range r.CapMap {
		raw := make([]json.RawMessage, 0, len(vs))
		for _, v := range vs {
			raw = append(raw, json.RawMessage(v))
		}
		out.CapMap[string(k)] = raw
	}
	return out
}

func addrStrings(as []netip.Addr) []string {
	out := make([]string, 0, len(as))
	for _, a := range as {
		out = append(out, a.String())
	}
	return out
}

func nonNil[T any](s []T) []T {
	if s == nil {
		return []T{}
	}
	return s
}
