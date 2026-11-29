package main

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"io"
	"net/http"
	"os"
	"os/signal"
	"path/filepath"
	"syscall"
	"time"

	"github.com/agentrail-co/software-factory/go/factory-net/internal/api"
	"github.com/agentrail-co/software-factory/go/factory-net/internal/gitproxy"
	"github.com/agentrail-co/software-factory/go/factory-net/internal/node"
)

func gitFlags(fs *flag.FlagSet) *gitproxy.Config {
	var config gitproxy.Config
	fs.IntVar(&config.Port, "git-port", 0, "Git TCP port (0 selects a free port)")
	fs.StringVar(&config.DockerGateway, "git-docker-gateway", "", "Linux Docker bridge IPv4 address (default: docker0)")
	fs.Int64Var(&config.MaxPackBytes, "git-max-pack-bytes", 32<<20, "maximum bytes in one incoming pack")
	return &config
}

func runGit(args []string) int {
	fs := flag.NewFlagSet("git-proxy", flag.ContinueOnError)
	config := gitFlags(fs)
	socket := fs.String("socket", "", "owner-only Unix control socket (required)")
	exitOnEOF := fs.Bool("exit-on-stdin-close", false, "exit when the supervising process closes stdin")
	if fs.Parse(args) != nil || *socket == "" {
		fs.Usage()
		return 2
	}
	proxy, err := gitproxy.Start(*config)
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		return 1
	}
	defer proxy.Close()
	ln, err := node.ListenUnix(*socket)
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		return 1
	}
	defer ln.Close()
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	if *exitOnEOF {
		go func() { _, _ = io.Copy(io.Discard, os.Stdin); stop() }()
	}
	control := api.New(api.Config{GitProxy: proxy, GitDataPort: proxy.Port(), StateDir: filepath.Dir(*socket)})
	defer control.Close(ctx)
	server := &http.Server{Handler: control.StandaloneHandler(), ReadHeaderTimeout: 10 * time.Second}
	go func() { <-ctx.Done(); server.Close() }()
	if err := server.Serve(ln); err != nil && !errors.Is(err, http.ErrServerClosed) {
		fmt.Fprintln(os.Stderr, err)
		return 1
	}
	return 0
}
