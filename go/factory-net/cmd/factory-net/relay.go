package main

import (
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"log"
	"net/http"
	"net/url"
	"os"
	"os/signal"
	"path/filepath"
	"syscall"
	"time"

	"github.com/agentrail-co/software-factory/go/factory-net/internal/relay"
)

func coordinatorUpstream(origin, socket string) (relay.Upstream, error) {
	if !filepath.IsAbs(socket) {
		return relay.Upstream{}, errors.New("--socket must be an absolute worker factory-net socket path")
	}
	u, err := url.Parse(origin)
	if err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Hostname() == "" ||
		u.User != nil || u.ForceQuery || u.RawQuery != "" || u.Fragment != "" ||
		(u.Path != "" && u.Path != "/") {
		return relay.Upstream{}, errors.New("--coordinator requires a tailnet HTTP(S) origin")
	}
	return relay.Upstream{
		Origin: &url.URL{Scheme: "http", Host: "localhost", Path: "/proxy/" + u.Scheme + "/" + u.Host},
		Socket: socket,
	}, nil
}

func runRelay(args []string) int {
	fs := flag.NewFlagSet("relay", flag.ContinueOnError)
	socket := fs.String("socket", "", "worker factory-net Unix socket (required)")
	coordinator := fs.String("coordinator", "", "coordinator data-plane HTTP(S) origin on the tailnet (required)")
	port := fs.Int("port", 0, "loopback and Docker bridge TCP port (0 selects a free port)")
	bridge := fs.String("docker-bridge", "", "Linux Docker bridge interface (defaults to docker0 when present)")
	if err := fs.Parse(args); err != nil {
		return 2
	}
	upstream, err := coordinatorUpstream(*coordinator, *socket)
	if err != nil || fs.NArg() != 0 || *port < 0 || *port > 65535 {
		if err != nil {
			fmt.Fprintln(os.Stderr, err)
		}
		fs.Usage()
		return 2
	}
	listeners, ready, err := relay.Listen(*port, *bridge)
	if err != nil {
		fmt.Fprintln(os.Stderr, "start relay:", err)
		return 1
	}
	for _, ln := range listeners {
		defer ln.Close()
	}
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	srv := &http.Server{
		Handler: relay.Worker(upstream), ReadHeaderTimeout: 10 * time.Second, IdleTimeout: time.Minute,
		ErrorLog: log.New(io.Discard, "", 0),
	}
	defer srv.Close()
	stopped := make(chan error, len(listeners))
	for _, ln := range listeners {
		go func() { stopped <- srv.Serve(ln) }()
	}
	if err := json.NewEncoder(os.Stdout).Encode(ready); err != nil {
		fmt.Fprintln(os.Stderr, "write relay endpoints:", err)
		return 1
	}
	select {
	case <-ctx.Done():
		return 0
	case err := <-stopped:
		fmt.Fprintln(os.Stderr, "relay listener stopped:", err)
		return 1
	}
}
