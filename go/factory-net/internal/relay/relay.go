// Package relay forwards the two sandbox traffic classes between fixed listeners.
package relay

import (
	"context"
	"io"
	"log"
	"net"
	"net/http"
	"net/http/httputil"
	"net/url"
	"strings"
	"time"
)

type Upstream struct {
	Origin *url.URL
	Socket string
}

type route string

const (
	model route = "/model"
	git   route = "/git"
)

// match implements DATA_PLANE. Validate the escaped path before either
// proxy gets a chance to normalize it.
func match(r *http.Request) route {
	if r.Method == http.MethodConnect || r.Header.Get("Upgrade") != "" {
		return ""
	}
	path := r.URL.EscapedPath()
	parts := strings.Split(path, "/")
	if len(parts) < 4 || parts[0] != "" {
		return ""
	}
	for i, part := range parts[1:] {
		decoded, err := url.PathUnescape(part)
		if err != nil || decoded == "." || decoded == ".." ||
			strings.ContainsAny(decoded, "/\\\x00") || (part == "" && i != len(parts)-2) {
			return ""
		}
	}
	switch parts[1] {
	case "model":
		if parts[2] == "anthropic" || parts[2] == "openai" {
			return model
		}
	case "git":
		if len(parts) < 5 || parts[2] == "" || parts[3] == "" || r.URL.ForceQuery {
			return ""
		}
		switch strings.Join(parts[4:], "/") {
		case "info/refs":
			if r.Method == http.MethodGet && (r.URL.RawQuery == "service=git-upload-pack" || r.URL.RawQuery == "service=git-receive-pack") {
				return git
			}
		case "git-upload-pack", "git-receive-pack":
			if r.Method == http.MethodPost && r.URL.RawQuery == "" {
				return git
			}
		}
	}
	return ""
}

// Worker preserves the URL for the coordinator to validate independently.
func Worker(coordinator Upstream) http.Handler {
	proxy := forwarding(coordinator, "")
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if match(r) == "" {
			http.NotFound(w, r)
			return
		}
		proxy.ServeHTTP(w, r)
	})
}

// DataPlane strips the routing prefix after authenticating the tailnet peer.
func DataPlane(modelTarget, gitTarget Upstream, grant func(*http.Request) context.Context) http.Handler {
	modelProxy := forwarding(modelTarget, model)
	gitProxy := forwarding(gitTarget, git)
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		kind := match(r)
		if kind == "" {
			http.NotFound(w, r)
			return
		}
		grantCtx := grant(r)
		if grantCtx == nil || grantCtx.Err() != nil {
			http.Error(w, "worker grant required", http.StatusForbidden)
			return
		}
		ctx, cancel := context.WithCancel(r.Context())
		defer cancel()
		stop := context.AfterFunc(grantCtx, cancel)
		defer stop()
		r = r.WithContext(ctx)
		if kind == model {
			modelProxy.ServeHTTP(w, r)
		} else {
			gitProxy.ServeHTTP(w, r)
		}
	})
}

func forwarding(target Upstream, strip route) *httputil.ReverseProxy {
	dial := (&net.Dialer{Timeout: 5 * time.Second}).DialContext
	transport := &http.Transport{
		DialContext: dial, DisableCompression: true, IdleConnTimeout: time.Minute,
	}
	if target.Socket != "" {
		transport.DialContext = func(ctx context.Context, _, _ string) (net.Conn, error) {
			return dial(ctx, "unix", target.Socket)
		}
	}
	return &httputil.ReverseProxy{
		Transport:     transport,
		FlushInterval: -1,
		ErrorLog:      log.New(io.Discard, "", 0), // capability URLs must stay out of logs
		Rewrite: func(pr *httputil.ProxyRequest) {
			pr.Out.URL.Path = strings.TrimPrefix(pr.Out.URL.Path, string(strip))
			pr.Out.URL.RawPath = strings.TrimPrefix(pr.Out.URL.RawPath, string(strip))
			pr.SetURL(target.Origin)
			pr.Out.URL.RawQuery = pr.In.URL.RawQuery
			for name := range pr.Out.Header {
				if strings.HasPrefix(strings.ToLower(name), "factory-net-") {
					pr.Out.Header.Del(name)
				}
			}
		},
		ErrorHandler: func(w http.ResponseWriter, _ *http.Request, _ error) {
			http.Error(w, "data-plane upstream unavailable", http.StatusBadGateway)
		},
	}
}
