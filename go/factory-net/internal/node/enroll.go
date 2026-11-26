package node

import (
	"errors"
	"strconv"
	"strings"

	// tsnet resolves OAuth client secrets through this optional feature.
	_ "tailscale.com/feature/oauthkey"
	"tailscale.com/tailcfg"
)

func oauthSecret(o Options) (string, error) {
	if o.ClientSecret == "" {
		return "", nil
	}
	if o.AuthKey != "" || o.ControlURL != "" {
		return "", errors.New("OAuth enrollment requires hosted Tailscale and cannot be combined with an auth key")
	}
	if len(o.Tags) == 0 {
		return "", errors.New("OAuth enrollment requires at least one tag")
	}
	for _, tag := range o.Tags {
		if tailcfg.CheckTag(tag) != nil {
			return "", errors.New("OAuth enrollment requires valid tag: names")
		}
	}
	const prefix = "tskey-client-"
	suffix, ok := strings.CutPrefix(o.ClientSecret, prefix)
	if !ok || suffix == "" || strings.ContainsAny(suffix, "?&# \t\r\n") {
		return "", errors.New("invalid Tailscale OAuth client secret")
	}
	return o.ClientSecret + "?ephemeral=" + strconv.FormatBool(o.Ephemeral), nil
}
