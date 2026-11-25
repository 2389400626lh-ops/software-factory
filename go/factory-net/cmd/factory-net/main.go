// Command factory-net runs the tailnet sidecar and the scoped Git proxy.
package main

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"log/slog"
	"net/http"
	"os"
	"os/signal"
	"runtime/debug"
	"strconv"
	"strings"
	"syscall"
	"time"

	"github.com/agentrail-co/software-factory/go/factory-net/internal/api"
	"github.com/agentrail-co/software-factory/go/factory-net/internal/gateway"
	"github.com/agentrail-co/software-factory/go/factory-net/internal/gitproxy"
	"github.com/agentrail-co/software-factory/go/factory-net/internal/node"
)

// version is set at build time with -ldflags "-X main.version=...".
var version = "dev"

const usage = `factory-net: the software factory's network sidecar

Usage:
  factory-net node [flags]   join a tailnet and serve the local API
  factory-net git-proxy [flags]   serve Git and its local control API without a tailnet
  factory-net gateway            serve sandbox egress using configuration on stdin
  factory-net version        print versions

Run "factory-net node -h" for node flags.
`

func main() {
	if len(os.Args) < 2 {
		fmt.Fprint(os.Stderr, usage)
		os.Exit(2)
	}
	switch os.Args[1] {
	case "node":
		os.Exit(runNode(os.Args[2:]))
	case "gateway":
		if err := gateway.Run(os.Args[2:], os.Stdin, os.Stdout); err != nil {
			fmt.Fprintln(os.Stderr, err)
			os.Exit(1)
		}
	case "git-proxy":
		os.Exit(runGit(os.Args[2:]))
	case "version", "--version", "-v":
		fmt.Printf("factory-net %s (tailscale.com %s)\n", version, tailscaleModuleVersion())
	case "help", "-h", "--help":
		fmt.Print(usage)
	default:
		fmt.Fprintf(os.Stderr, "factory-net: unknown command %q\n\n%s", os.Args[1], usage)
		os.Exit(2)
	}
}

type listFlag []string

func (l *listFlag) String() string { return strings.Join(*l, ",") }
func (l *listFlag) Set(v string) error {
	for _, p := range strings.Split(v, ",") {
		if p = strings.TrimSpace(p); p != "" {
			*l = append(*l, p)
		}
	}
	return nil
}

type exposeFlag struct {
	reqs []api.ExposeRequest
	tls  string
}

func (e *exposeFlag) String() string { return "" }
func (e *exposeFlag) Set(v string) error {
	port, target, ok := strings.Cut(v, "=")
	n, err := strconv.Atoi(port)
	if !ok || err != nil {
		return fmt.Errorf("want PORT=TARGET, e.g. 80=http://127.0.0.1:8080, got %q", v)
	}
	e.reqs = append(e.reqs, api.ExposeRequest{Port: n, Target: target, TLS: e.tls})
	return nil
}

func runNode(args []string) int {
	fs := flag.NewFlagSet("node", flag.ContinueOnError)
	var (
		controlURL  = fs.String("control-url", os.Getenv("FACTORY_NET_CONTROL_URL"), "coordination server URL, e.g. a Headscale (env FACTORY_NET_CONTROL_URL; empty means Tailscale's hosted control plane)")
		stateDir    = fs.String("state-dir", "", "directory for this node's keys and state (required, one per node)")
		hostname    = fs.String("hostname", "", "hostname on the tailnet (required)")
		socket      = fs.String("socket", "", "Unix socket for the local API (default <state-dir>/factory-net.sock)")
		authKeyFile = fs.String("authkey-file", "", "file holding the auth key; otherwise env FACTORY_NET_AUTHKEY or TS_AUTHKEY")
		ephemeral   = fs.Bool("ephemeral", false, "register as an ephemeral node, removed when it goes offline")
		udpPort     = fs.Uint("port", 0, "UDP port for WireGuard (0 picks one)")
		verbose     = fs.Bool("verbose", false, "log tsnet's backend logs to stderr")
		uploadLogs  = fs.Bool("upload-logs", false, "send tsnet logs to Tailscale's log service (off by default)")
		tags        listFlag
		expose      = &exposeFlag{tls: api.TLSNone}
		exposeTLS   = &exposeFlag{tls: api.TLSTailnetCert}
	)
	gitConfig := gitFlags(fs)
	fs.Var(&tags, "tag", "tag to advertise, e.g. tag:worker (repeat or comma-separate)")
	fs.Var(expose, "expose", "PORT=TARGET: serve a local HTTP server on a tailnet port, plain HTTP inside WireGuard (repeatable)")
	fs.Var(exposeTLS, "expose-https", "PORT=TARGET: like --expose, with a control-plane-issued certificate (Tailscale SaaS only)")
	if err := fs.Parse(args); err != nil {
		return 2
	}
	log := slog.New(slog.NewTextHandler(os.Stderr, nil)).With("node", *hostname)
	if *stateDir == "" || *hostname == "" {
		fmt.Fprintln(os.Stderr, "factory-net node: --state-dir and --hostname are required")
		return 2
	}
	if *udpPort > 65535 {
		fmt.Fprintln(os.Stderr, "factory-net node: --port must be 0-65535")
		return 2
	}
	for _, t := range tags {
		if !strings.HasPrefix(t, "tag:") {
			fmt.Fprintf(os.Stderr, "factory-net node: tag %q must start with \"tag:\"\n", t)
			return 2
		}
	}
	if *socket == "" {
		*socket = *stateDir + "/factory-net.sock"
	}
	authKey, err := readAuthKey(*authKeyFile)
	if err != nil {
		log.Error("read auth key", "err", err)
		return 1
	}

	ln, err := node.ListenUnix(*socket)
	if err != nil {
		log.Error("listen on socket", "socket", *socket, "err", err)
		return 1
	}
	defer os.Remove(*socket)

	opts := node.Options{
		ControlURL: *controlURL,
		StateDir:   *stateDir,
		Hostname:   *hostname,
		Tags:       tags,
		AuthKey:    authKey,
		Ephemeral:  *ephemeral,
		Port:       uint16(*udpPort),
		UploadLogs: *uploadLogs,
		UserLogf:   func(f string, a ...any) { log.Info("tsnet: " + fmt.Sprintf(f, a...)) },
	}
	if *verbose {
		opts.Logf = func(f string, a ...any) { log.Debug("tsnet: " + fmt.Sprintf(f, a...)) }
		log = slog.New(slog.NewTextHandler(os.Stderr, &slog.HandlerOptions{Level: slog.LevelDebug})).With("node", *hostname)
	}
	n, err := node.Start(opts)
	if err != nil {
		log.Error("start node", "err", err)
		return 1
	}

	git, err := gitproxy.Start(*gitConfig)
	if err != nil {
		log.Error("start git proxy", "err", err)
		n.Close()
		return 1
	}
	defer git.Close()
	apiSrv := api.New(api.Config{
		GitProxy:   git,
		Tailnet:    n,
		ControlURL: *controlURL,
		Build:      api.BuildInfo{Version: version, TailscaleVersion: tailscaleModuleVersion()},
		Logf:       func(f string, a ...any) { log.Info(fmt.Sprintf(f, a...)) },
	})
	httpSrv := &http.Server{Handler: apiSrv.Handler(), ReadHeaderTimeout: 10 * time.Second}
	go func() {
		if err := httpSrv.Serve(ln); err != nil && !errors.Is(err, http.ErrServerClosed) {
			log.Error("api server stopped", "err", err)
		}
	}()
	log.Info("local API listening", "socket", *socket, "control_url", *controlURL, "tags", tags.String())

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	go func() {
		st, err := n.Up(ctx)
		if err != nil {
			if ctx.Err() == nil {
				log.Error("join tailnet", "err", err)
			}
			return
		}
		var ips []string
		for _, ip := range st.TailscaleIPs {
			ips = append(ips, ip.String())
		}
		log.Info("joined tailnet", "dns_name", strings.TrimSuffix(st.Self.DNSName, "."), "ips", strings.Join(ips, ","))
		for _, r := range append(expose.reqs, exposeTLS.reqs...) {
			if _, err := apiSrv.Expose(r); err != nil {
				log.Error("expose", "port", r.Port, "target", r.Target, "err", err)
			}
		}
	}()

	<-ctx.Done()
	log.Info("shutting down")
	shutCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	apiSrv.Close(shutCtx)
	_ = httpSrv.Shutdown(shutCtx)
	if err := n.Close(); err != nil {
		log.Error("close node", "err", err)
	}
	return 0
}

// readAuthKey reads the key from a file, or the environment. Keys are never
// taken as a flag value, where any local user could read them from ps.
func readAuthKey(file string) (string, error) {
	if file != "" {
		b, err := os.ReadFile(file)
		if err != nil {
			return "", err
		}
		return strings.TrimSpace(string(b)), nil
	}
	if k := os.Getenv("FACTORY_NET_AUTHKEY"); k != "" {
		return k, nil
	}
	return "", nil // tsnet falls back to TS_AUTHKEY itself
}

func tailscaleModuleVersion() string {
	bi, ok := debug.ReadBuildInfo()
	if !ok {
		return "unknown"
	}
	for _, d := range bi.Deps {
		if d.Path == "tailscale.com" {
			return d.Version
		}
	}
	return "unknown"
}
