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
	"path/filepath"
	"runtime/debug"
	"strconv"
	"strings"
	"syscall"
	"time"

	"tailscale.com/ipn/ipnstate"

	"github.com/agentrail-co/software-factory/go/factory-net/internal/api"
	"github.com/agentrail-co/software-factory/go/factory-net/internal/gateway"
	"github.com/agentrail-co/software-factory/go/factory-net/internal/gitproxy"
	"github.com/agentrail-co/software-factory/go/factory-net/internal/node"
	"github.com/agentrail-co/software-factory/go/factory-net/internal/system"
)

// version is set at build time with -ldflags "-X main.version=...".
var version = "dev"

const usage = `factory-net: the software factory's network sidecar

Usage:
  factory-net node [flags]   join a tailnet and serve the local API
  factory-net git-proxy [flags]   serve Git and its local control API without a tailnet
  factory-net relay [flags]  forward sandbox Git and model traffic to the coordinator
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
	case "relay":
		os.Exit(runRelay(os.Args[2:]))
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

type runningNode interface {
	api.Tailnet
	Up(context.Context) (*ipnstate.Status, error)
	Close() error
}

func runNode(args []string) int {
	fs := flag.NewFlagSet("node", flag.ContinueOnError)
	var (
		backend          = fs.String("backend", "auto", "auto, embedded, or system; auto probes LocalAPI when no embedded node settings are supplied")
		tailscaledSocket = fs.String("tailscaled-socket", "", "override the system LocalAPI Unix socket")
		oauthStdin       = fs.Bool("oauth-client-secret-stdin", false, "read a hosted OAuth client secret from stdin instead of FACTORY_NET_OAUTH_CLIENT_SECRET or TS_CLIENT_SECRET")
		controlURL       = fs.String("control-url", os.Getenv("FACTORY_NET_CONTROL_URL"), "coordination server URL, e.g. a Headscale (env FACTORY_NET_CONTROL_URL; empty means Tailscale's hosted control plane)")
		stateDir         = fs.String("state-dir", "", "directory for this node's keys and state (required, one per node)")
		hostname         = fs.String("hostname", "", "hostname on the tailnet (required for the embedded backend)")
		socket           = fs.String("socket", "", "Unix socket for the local API (default <state-dir>/factory-net.sock)")
		authKeyFile      = fs.String("authkey-file", "", "file holding the auth key; otherwise env FACTORY_NET_AUTHKEY or TS_AUTHKEY")
		ephemeral        = fs.Bool("ephemeral", false, "register as an ephemeral node, removed when it goes offline")
		udpPort          = fs.Uint("port", 0, "UDP port for WireGuard (0 picks one)")
		verbose          = fs.Bool("verbose", false, "log tsnet's backend logs to stderr")
		uploadLogs       = fs.Bool("upload-logs", false, "send tsnet logs to Tailscale's log service (off by default)")
		tags             listFlag
		expose           = &exposeFlag{tls: api.TLSNone}
		exposeTLS        = &exposeFlag{tls: api.TLSTailnetCert}
	)
	gitConfig := gitFlags(fs)
	fs.Var(&tags, "tag", "tag to advertise, e.g. tag:worker (repeat or comma-separate)")
	fs.Var(expose, "expose", "PORT=TARGET: serve a local HTTP server on a tailnet port, plain HTTP inside WireGuard (repeatable)")
	fs.Var(exposeTLS, "expose-https", "PORT=TARGET: like --expose, with a control-plane-issued certificate (Tailscale SaaS only)")
	if err := fs.Parse(args); err != nil {
		return 2
	}
	log := slog.New(slog.NewTextHandler(os.Stderr, nil)).With("node", *hostname)
	if *stateDir == "" && *socket == "" {
		fmt.Fprintln(os.Stderr, "factory-net node: --state-dir or --socket is required")
		return 2
	}
	if *udpPort > 65535 {
		fmt.Fprintln(os.Stderr, "factory-net node: --port must be 0-65535")
		return 2
	}
	for _, t := range tags {
		if suffix, ok := strings.CutPrefix(t, "tag:"); !ok || suffix == "" {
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

	clientSecret, err := readClientSecret(*oauthStdin, os.Stdin)
	if err != nil {
		log.Error("read OAuth client secret", "err", err)
		return 1
	}
	embeddedSettings := *controlURL != "" || *authKeyFile != "" || authKey != "" || clientSecret != "" ||
		len(tags) != 0 || *ephemeral || *udpPort != 0 || *uploadLogs ||
		envAny("TS_AUTHKEY", "TS_AUTH_KEY", "TS_CONTROL_URL")
	if *backend != "auto" && *backend != "embedded" && *backend != "system" {
		fmt.Fprintln(os.Stderr, "factory-net node: --backend must be auto, embedded, or system")
		return 2
	}
	if *tailscaledSocket != "" && (*backend == "embedded" || embeddedSettings) {
		fmt.Fprintln(os.Stderr, "factory-net node: --tailscaled-socket requires the system backend")
		return 2
	}
	if *backend == "system" && embeddedSettings {
		fmt.Fprintln(os.Stderr, "factory-net node: enrollment and embedded network settings require the embedded backend")
		return 2
	}

	// Install signal handling before the socket becomes visible to supervisors.
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	ln, err := node.ListenUnix(*socket)
	if err != nil {
		log.Error("listen on socket", "socket", *socket, "err", err)
		return 1
	}
	defer ln.Close()

	opts := node.Options{
		ControlURL:   *controlURL,
		StateDir:     *stateDir,
		Hostname:     *hostname,
		Tags:         tags,
		AuthKey:      authKey,
		ClientSecret: clientSecret,
		Ephemeral:    *ephemeral,
		Port:         uint16(*udpPort),
		UploadLogs:   *uploadLogs,
		UserLogf:     func(f string, a ...any) { log.Info("tsnet: " + fmt.Sprintf(f, a...)) },
	}
	if *verbose {
		opts.Logf = func(f string, a ...any) { log.Debug("tsnet: " + fmt.Sprintf(f, a...)) }
		log = slog.New(slog.NewTextHandler(os.Stderr, &slog.HandlerOptions{Level: slog.LevelDebug})).With("node", *hostname)
	}
	var n runningNode
	build := api.BuildInfo{Version: version, TailscaleVersion: tailscaleModuleVersion()}
	probeSystem := *backend == "system" || (*backend == "auto" && !embeddedSettings && (*hostname == "" || *tailscaledSocket != ""))
	if probeSystem {
		detected, err := system.Detect(ctx, *tailscaledSocket)
		if ctx.Err() != nil {
			return 0
		}
		if err == nil {
			n = detected
			build.Backend = "system"
			*controlURL = detected.ControlURL(ctx)
		} else if *backend == "system" || *tailscaledSocket != "" {
			log.Error("detect system Tailscale", "err", err)
			return 1
		}
	}
	if n == nil {
		if ctx.Err() != nil {
			return 0
		}
		if *stateDir == "" || *hostname == "" {
			fmt.Fprintln(os.Stderr, "factory-net node: embedded backend requires --state-dir and --hostname")
			return 2
		}
		embedded, err := node.Start(opts)
		if err != nil {
			log.Error("start node", "err", err)
			return 1
		}
		n = embedded
		build.Backend = "embedded"
	}

	if ctx.Err() != nil {
		_ = n.Close()
		return 0
	}
	git, err := gitproxy.Start(*gitConfig)
	if err != nil {
		log.Error("start git proxy", "err", err)
		n.Close()
		return 1
	}
	defer git.Close()
	revocationDir := *stateDir
	if revocationDir == "" {
		revocationDir = filepath.Join(filepath.Dir(*socket), "factory-net-state")
		if err := os.MkdirAll(revocationDir, 0o700); err != nil {
			log.Error("create the revocation directory", "dir", revocationDir, "err", err)
			return 1
		}
	}
	apiSrv := api.New(api.Config{
		GitProxy:    git,
		GitDataPort: gitConfig.Port,
		Tailnet:     n,
		ControlURL:  *controlURL,
		Build:       build,
		// Data-plane revocations survive a restart of this node (P2-F34, P2-R2c M2), in its state
		// directory, or, for a socket-only node, beside its socket.
		StateDir: revocationDir,
		Logf:     func(f string, a ...any) { log.Info(fmt.Sprintf(f, a...)) },
	})
	httpSrv := &http.Server{Handler: apiSrv.Handler(), ReadHeaderTimeout: 10 * time.Second}
	go func() {
		if err := httpSrv.Serve(ln); err != nil && !errors.Is(err, http.ErrServerClosed) {
			log.Error("api server stopped", "err", err)
		}
	}()
	log.Info("local API listening", "socket", *socket, "control_url", *controlURL, "tags", tags.String(), "backend", build.Backend)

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
		var dnsName string
		if st.Self != nil {
			dnsName = strings.TrimSuffix(st.Self.DNSName, ".")
		}
		log.Info("joined tailnet", "dns_name", dnsName, "ips", strings.Join(ips, ","))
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
