# ADR-0005: Networking: `factory-net` with `tsnet` and Headscale

- **Status:** proposed
- **Date:** 2026-11-24
- **Task:** P0-07 · **Author:** task agent, Claude Opus 5.5
- **Plan sections:** docs/architecture-plan.md §5.9 (network layers, none required), §5.6 (identity), §5.11 (stack), §10 (risk row "Tailscale limits")

## Question

For the opt-in tailnet path, can one small Go sidecar embedding `tsnet` give the TypeScript side what it needs, against a self-hosted Headscale and against Tailscale's hosted control plane? It needs to:

- listen on the tailnet
- dial peers
- learn who is calling (`WhoIs`)

It must do this with no OS-level VPN and no admin rights. And what should the seam between the TS code and the Go code be?

## Options considered

| Option | For | Against |
| ------ | --- | ------- |
| **`tsnet` in a Go sidecar (`factory-net`), HTTP API on a Unix socket** (chosen) | `tsnet` is Tailscale's supported embedding API. No VPN, no root. Per-node state dir. The TS side stays runtime-neutral (plain HTTP over `node:http`). The same binary later holds the egress and git proxies (§5.11) | A second binary to ship (about 20 MiB). An IPC hop per call (measured at about 0.1 ms) |
| `libtailscale` (C library) through FFI | One process | FFI differs between Bun (`bun:ffi`) and Node (no stable FFI), which breaks runtime neutrality. A C archive to build per target. No tagged releases |
| `tailscale-rs` | Native, has bindings | "Preview, experimental". No Node binding. We write no Rust (§5.11) |
| The user's installed Tailscale and its LocalAPI or CLI (what T3 Code does) | Nothing to ship | Needs an install, admin rights and an OS VPN, and the machine joins as the user, not as a worker. This stays as layer 2 ("detected Tailscale"); a second `api.Tailnet` implementation over the system LocalAPI could serve it later behind the same socket API |
| NetBird `client/embed` | Fully open stack | AGPL-3.0 management and signal servers. Identity lookup returns a public key and FQDN, with no user or app capabilities. It stays the open alternative in §5.9 |

## Evidence

All numbers are from one machine (macOS 27.2, Apple Silicon), Docker 29.9.3, Go 1.27.4 toolchain, Bun 1.2.15, Node 24.

### The demo: `spikes/net/run.sh`

The script sets up and checks this:

- Headscale v0.29.7 in Docker (`sf-p0-07-headscale`, 127.0.0.1:58080), with the policy in [`spikes/net/headscale/policy.hujson`](../../spikes/net/headscale/policy.hujson). The policy uses grants with an app capability.
- Users and pre-auth keys are created at runtime. Keys are written to a 0700 temp dir, never printed, expired once every node has joined, and deleted at exit.
- Three `factory-net node` processes, each with its own state dir: `worker-1` and `worker-2` (`tag:worker`) and `alice-laptop` (a node owned by user `alice`).
- Each node exposes a small TS server ([`worker-server.ts`](../../spikes/net/worker-server.ts)) on tailnet port 80. That server's handler calls `GET /whois` on its own node's Unix socket with the forwarded caller address, and returns the result.
- [`demo.ts`](../../spikes/net/demo.ts) makes the calls through the nodes' `/proxy` endpoints with `packages/net`, and asserts each claim.

Evidence: [`spikes/net/results/2026-11-24-darwin-arm64.json`](../../spikes/net/results/2026-11-24-darwin-arm64.json) and its [log](../../spikes/net/results/2026-11-24-darwin-arm64.run.txt). Four full runs passed in a row; each takes about 50 s including the Go build.

| Check | Result |
| --- | --- |
| Workers are tagged nodes with no user; the laptop is a user node | pass: Headscale shows `user=tagged-devices tags=tag:worker` for the workers; `/status` reports no user for them |
| alice → worker-1 allowed; WhoIs from inside the worker's TS handler | pass: `{"kind":"user","user":{"loginName":"alice","displayName":"Alice"},"capMap":{"agentrail.dev/cap/factory":[{"role":"operator"}]}}` |
| worker-2 → worker-1 allowed; caller is a tagged node | pass: `{"kind":"tagged","user":null,"tags":["tag:worker"],"capMap":{"agentrail.dev/cap/factory":[{"role":"worker"}]}}` |
| A spoofed `Factory-Net-Remote-Addr` header is replaced with the real caller | pass |
| worker-1 → alice and worker-2 → alice denied by the ACL | pass: `dial_failed` after 5003 ms (the dial timeout). alice-laptop does serve port 80, so this is the policy, not a closed port. The receiving node drops the packets silently |
| The proxy refuses non-tailnet destinations (`1.1.1.1`) | pass: `forbidden`, and no dial is attempted |
| worker-1 rejoins after a restart from its state dir, with no auth key (the key was already expired) | pass |
| Headscale evaluates the policy's `tests` block against live nodes (`headscale policy check`) | pass. A deliberately wrong expectation fails with `tag:worker -> tag:worker:80: expected DENIED, got ALLOWED` |
| Time from starting three nodes to all three `Running` | 4–5 s |
| Request latency, 50 calls each. Path: TS client → socket → proxy → WireGuard → worker's factory-net → TS server → WhoIs over socket → back | alice → worker-1 p50 **1.2 ms**, p95 2.1 ms; worker-2 → worker-1 p50 **0.9 ms**, p95 1.3 ms (the committed run; earlier runs were within 0.4 ms) |
| Path taken | `direct` (peer-to-peer UDP) for every pair |
| Sockets held by the factory-net processes (`lsof`) | Established TCP goes only to `127.0.0.1:58080` (Headscale) and the loopback TS servers. Nothing goes to Tailscale's servers: log upload is off, and DERP is Headscale's embedded server. UDP: WireGuard binds `*:58041`–`*:58043` (all interfaces, IPv4 and IPv6) |

### Tests

| Command | Result |
| --- | --- |
| `cd go/factory-net && go test -race ./...` | 16 tests pass. They cover status and WhoIs mapping (user vs tagged, null user), error codes, expose (forwarding, header stripping, Unix-socket targets, a dead backend gives a JSON 502, target validation, conflicts), the proxy (name resolution, refusing non-tailnet IPs, policy-style drops, no forged `Factory-Net-Error`), socket permissions (0600, stale-socket replacement) |
| `TestTwoNodesOverInProcessControl` (inside `go test`) | Two real `tsnet` nodes against Tailscale's in-process `testcontrol` and DERP, with no Docker: expose, then proxy, then WhoIs names the caller. 1.2 s |
| `bun run test` and `bun run test:bun` (`packages/net`) | 23 tests on each runtime: parsing of the Go golden files, which serve as the shared contract fixtures; error mapping; timeouts; `fetch` through `/proxy`. Also 4 tests against the real binary with an unreachable control URL, which skip with a message if the binary isn't built |

### Binary size and cross-compilation (`spikes/net/build-matrix.sh`)

Pure Go (`CGO_ENABLED=0`, `-trimpath`), statically linked, built on one Mac:

| Target | Stripped (`-s -w`) | gzip -9 | Unstripped |
| --- | --- | --- | --- |
| darwin/arm64 | 19.9 MiB | 7.7 MiB | 29.1 MiB |
| linux/amd64 | 21.5 MiB | 8.4 MiB | 31.3 MiB |
| linux/arm64 | 19.9 MiB | 7.6 MiB | 29.1 MiB |

- **Linux binaries:** both run in `alpine:3.22` containers (arm64 natively, amd64 emulated). They print their version, start a node and create the API socket with mode `srw-------`.
- **Omitting features:** dropping 38 unused Tailscale features with `ts_omit_*` build tags (ssh, drive, taildrop, kube, aws, logtail, …) saves only 1.2 MiB (6%). It also breaks building the test harness, which imports `feature/ssh`. Not worth it.

### Findings

1. **tsnet's LocalClient costs about 20 ms per call on macOS.** On every request, `local.Client` looks up a LocalAPI token through `safesocket.LocalTCPPortAndToken()`. On macOS, that searches for a system Tailscale.app's "sameuserproof" token, possibly by running `lsof`. Every WhoIs and Status call took a flat 19–21 ms, so the first demo run measured p50 65 ms per request.
   - **Fix:** build our own `local.Client{Dial: tsnetClient.Dial, OmitAuth: true}`. Calls drop to **50–160 µs** and request latency to about 1 ms.
   - **Side benefit:** we never send a system Tailscale's token to our in-process LocalAPI.
   - **Linux:** has no such lookup.
2. **Headscale grants carry app capabilities through to WhoIs.** The research notes listed this as unverified. A grant with `"app": {"agentrail.dev/cap/factory": [{"role": "operator"}]}` reaches the worker's `WhoIs(...).CapMap` unchanged. So factory roles can live in the tailnet policy (§5.9) on Headscale too.
3. **Headscale 0.29.7 rejects advertised tags at pre-auth registration** ("requested tags [tag:worker] are invalid or not permitted"). This happens even when the key belongs to the tag's owner. Tags must come from the pre-auth key (`--tags` on `preauthkeys create`). Tagged keys need no user, and the nodes belong to `tagged-devices`.
4. **Headscale refuses to start with an empty DERP map** ("initial DERPMap is empty, Headscale requires at least one entry"). Without TLS, its embedded DERP works only if clients set `TS_DEBUG_USE_DERP_HTTP=1` (the spike does). A real deployment gives Headscale TLS, or uses Tailscale's public DERP map. DERP payloads are end-to-end encrypted with node keys either way.
5. **Headscale issues no certificates.** `certDomains` is empty, so `tsnet.ListenTLS` fails. Its v0.29.7 feature list also marks Serve and Funnel as unsupported; the research notes said Serve was supported. factory-net doesn't depend on Serve: tsnet listeners need nothing from the control plane.
6. **`tailscale.com` v1.104.7 requires Go 1.27.4.** The repo's AGENTS.md says Go 1.24+. With `GOTOOLCHAIN=auto` (the default), Go 1.24.1 downloads and uses 1.27.4 transparently. CI must allow that download or install 1.27.4.
7. **The default version string leaked our own repo's git state.** `ipnstate.Status.Version` reported `1.104.7-dev20261124-g30f6003da-dirty`, built from our repo's VCS stamp. `/status` now reports factory-net's version and the `tailscale.com` module version from the build info instead.

## Decision

**GO WITH CONDITIONS:** `factory-net` embeds `tsnet` and serves the TS side over a Unix-socket HTTP API. It works the same against Headscale and Tailscale's hosted control plane; only `ControlURL` and the auth method change. `packages/net` is the TS client.

### TLS or the tailnet's encryption?

Exposures default to **plain HTTP inside the tailnet** (`tls: "none"`).

- **What WireGuard already gives.** It encrypts and authenticates every packet with node keys that the control plane distributes. `WhoIs` resolves the caller from the peer that sent those packets, so its identity is as strong as the node key.
- **Why TLS on top adds nothing.** A TLS layer adds nothing against a network attacker. It also adds nothing against a compromised control plane: that control plane would also be the certificate authority, or would need a second trust root we'd have to distribute.
- **Opt-in certificates.** `tls: "tailnet-cert"` (`tsnet.ListenTLS`) is there for browser-facing pages on Tailscale's hosted control plane, where a secure context matters. It needs MagicDNS and HTTPS enabled. Per Tailscale's docs (not re-verified here), those certificate names are published in public Certificate Transparency logs.
- **Headscale.** It can't issue certificates, so self-hosted tailnets use `none`.
- **Wording.** The P0-07 row said "HTTPS over the tailnet". Read it as "encrypted HTTP over the tailnet".

### Conditions

1. **Go toolchain:** the Go floor becomes 1.27.4 for `go/factory-net`, set by `go.mod`. AGENTS.md's "Go 1.24+" stays true only through toolchain auto-download, so the lead should update it.
2. **Authorization reads identity only from `WhoIs`.** Use `kind`, `tags` and `capMap`, never a header from the network. Exposed servers get the caller address in `Factory-Net-Remote-Addr`, which factory-net always overwrites.
3. **Workers are tagged nodes; people are user nodes.** On Headscale, tags come from pre-auth keys. On Tailscale SaaS, they come from `--tag` plus an OAuth client or tagged auth key.
4. **The API socket is owner-only (0600) and must never be mounted into a sandbox.** Anyone who can open it can make tailnet calls as that node.
5. **Release builds ship a third-party license file** for the 32 Go modules linked in (see Licensing).
6. **Headscale deployments run with TLS,** so DERP works without the debug knob. We document this and don't ship a TLS-less config outside spikes.

## Consequences

- **Call sites.** The coordinator and workers call `createNetClient({ socketPath })` from `@agentrail/net`:
  - `whois` for identity
  - `expose` to publish their HTTP server
  - `fetch("http://worker-1/...")` to call peers

  Nothing in TS links Tailscale.
- **Factory roles can live in tailnet grants as app capabilities** (`agentrail.dev/cap/factory` in the spike), on Headscale and SaaS alike. The coordinator treats a missing capability as no role.
- **The wire contract is hand-written for now,** in Go (`internal/api/types.go`) and TS (`packages/net/src/types.ts`), and pinned by shared golden files. §5.11 says JSON Schema is the source of truth with Go types generated. Move these types into `schemas/` once P0-01's tooling lands.
- **The socket API is a seam for layer 2.** An `api.Tailnet` backed by the system `tailscaled`'s LocalAPI could serve "detected Tailscale" peers through the same socket API.
- **Plan updates for the lead:**
  - §5.9 should list the Headscale caveats below.
  - §5.11 should note the Go 1.27.4 toolchain and the binary size (about 20 MiB, 8 MiB gzipped).
  - The P0-07 row's "HTTPS" should read as above.

### What changes with Tailscale's hosted control plane

From tsnet's source and Tailscale's docs. **Not run:** no Tailscale account or key was used in Phase 0.

| | Headscale (tested) | Tailscale SaaS |
| --- | --- | --- |
| Control URL | `--control-url https://headscale.example` | Omit it (tsnet's default) |
| Enrolling a worker | Pre-auth key from the Headscale CLI or API, with tags on the key | A tagged auth key, or an OAuth client secret (tsnet's `ClientSecret` mints keys; tags required), or workload identity federation (`ClientID` plus `IDToken`). factory-net passes only an auth key today; the other two are a small addition |
| Tags | From the key only (finding 3) | `--tag` plus `tagOwners` |
| Certificates | None | `tls: "tailnet-cert"` works, with names in public CT logs |
| Funnel (public ingress for webhooks, §5.9 option 3) | No | Yes (`ListenFunnel`) |
| Relays | Embedded DERP, or point at Tailscale's public DERP map | Tailscale's global DERP and peer relays |
| Tenancy | One tailnet per server. A hosted factory runs one Headscale per tenant | One tailnet per customer. A hosted factory joins customer tailnets with a customer-issued OAuth client |
| Limits | No seat limits. The Headscale FAQ estimates hundreds of nodes, CPU-bound on map generation | Free Personal plan: 6 users, 50 tagged resources (§5.9; not re-checked) |
| Log upload | Off (we set `TS_NO_LOGS_NO_SUPPORT`) | Off by default too. `--upload-logs` turns it on, which Tailscale support expects |
| Grants and app capabilities | Yes (finding 2) | Yes |

### Licensing

| Component | License | Notes |
| --- | --- | --- |
| `tailscale.com` (tsnet and everything it pulls in) | BSD-3-Clause | Statically linked. Binary distribution must reproduce the copyright notice |
| Go modules linked into `factory-net` | 17 BSD-3, 2 BSD-2, 6 MIT, 6 Apache-2.0 (gVisor, klauspost/compress, …), 1 ISC (coder/websocket) | 32 in all, per `go list -deps` plus their LICENSE files. No copyleft. The Apache-2.0 modules may carry NOTICE files we must keep |
| Headscale | BSD-3-Clause | We don't redistribute it. Users run the official image; the compose file pins its digest |
| smokescreen | MIT | Only proposed below; not used yet |
| NetBird | BSD-3 client, AGPL-3.0 servers | Not used |

- **Release files.** Phase 1 release builds should generate `THIRD_PARTY_LICENSES` for `factory-net`, for example with `go-licenses`. Not done here.
- **Copied code.** Two small adaptations (the Headscale example config and the tsnet test harness setup) are listed in `THIRD_PARTY.md`, with notices in the files.
- **Trademarks.** We say "works with Tailscale" and never name a product after it. Not checked with a lawyer.

### Headscale caveats

- **One tailnet per server.** It doesn't encourage running behind reverse proxies or in containers; its own FAQ says Docker deployment isn't officially supported.
- **No certificates, no Funnel, no Serve** (v0.29.7 feature list). OIDC groups can't be used in ACLs.
- **Tags come from pre-auth keys,** not from the client.
- **It needs a DERP map,** and its embedded DERP needs TLS for clients that don't set the debug flag.
- **Policy `tests` run in `headscale policy check`** against the live server, but at boot a failing test only logs a warning. Tests that name users who don't exist yet fail at boot.
- **Upgrades must go one minor version at a time** (0.28 → 0.29). Releases are frequent: 0.29.2 to 0.29.7 shipped in four months.
- **Governance:** one active maintainer is employed by Tailscale, per its README.

### Egress proxy and git proxy: design note (not built)

Both become subcommands of the same binary: `factory-net egress` and `factory-net git-proxy`. The coordinator configures them through the same kind of owner-only socket API, registering a run's allowlist and tokens and revoking them at teardown.

**Egress proxy (§5.6: default-deny; the run token never enters the sandbox).**

- **Gateway-bound traffic.** The sandbox calls the gateway at a plain-HTTP name the proxy answers, such as `http://gateway.factory.internal`. The proxy adds `Authorization: Bearer <run token>` and forwards to the real gateway over TLS. This is the same reverse-proxy pattern as `/expose`, about 100 lines. No CA has to be planted in the sandbox and nothing is intercepted.
- **Everything else.** `CONNECT` passthrough, checked against the run's hostname allowlist. Private and link-local destinations are blocked after DNS resolution, so the sandbox can't reach the host or the LAN. No TLS interception.
- **Use Stripe's smokescreen for the `CONNECT` part.** It is MIT-licensed and does exactly this: hostname ACLs per client role, a pluggable client-identity function, private-range blocking after resolution, and timeouts and rate limits. Use v1 (`github.com/stripe/smokescreen`, tag v0.1.0), which has a stable API.
- **Not smokescreen v2 yet.** v2 (`master`) adds per-domain MITM with `add_headers`, but has no release tag and its README warns its Go API will change. We don't need MITM if gateway traffic uses the reverse-proxy route above.
- **Client identity.** Use one listener per sandbox, or a per-run proxy credential, rather than smokescreen's mTLS client certificates.
- **Before committing to it,** a Phase 1 spike should check:
  - that smokescreen embeds as a library
  - how much it adds to the binary
  - that its ACLs can change at run time without a restart

**Git proxy.**

- **Remote.** A smart-HTTP reverse proxy. The sandbox's remote is `http://git.factory.internal/<owner>/<repo>.git`.
- **Credentials.** The proxy holds the run's one-hour GitHub App installation token and adds it upstream (`x-access-token` basic auth). It serves only the run's repository.
- **Ref check on push.** For `git-receive-pack`, it parses the pkt-line command list at the start of the request body (`<old> <new> <ref>`). It refuses the whole push if any ref falls outside `refs/heads/factory/<run>/`, or if it's a delete. Refusals use git's `ng` report-status, so the agent sees a clear error.
- **Read-only refs.** Fetches and `info/refs` pass through unchanged.
- **Dependencies.** This needs no smokescreen.
- **Tests.** Phase 1 tests should cover:
  - multi-ref pushes
  - pushes that create tags
  - thin packs
  - protocol v2 (`git-upload-pack`)

## Not verified

- **Tailscale's hosted control plane.** Nothing ran against it: ListenTLS certificates, OAuth and workload identity enrolment, advertised tags, Funnel and the plan limits all come from docs and source. The `tailnet-cert` mode is covered only by a unit test with a fake. A free tailnet and an OAuth client would settle it in Phase 2; that needs a real credential, so it isn't in Phase 0.
- **Separate machines and NAT traversal.** All nodes ran on one Mac and connected directly over local interfaces. No run crossed a real NAT or forced the DERP-only path, for example by blocking UDP. Run.sh doesn't measure the relayed path's latency.
- **Linux end to end.** The Linux binaries were only smoke-tested (version, startup, socket). The full demo ran on darwin/arm64 only.
- **Windows.** Not a target here. The socket code uses `syscall.Umask` and Unix sockets; Windows needs AF_UNIX or a named pipe.
- **Scale and lifetime.** Only three nodes. Not checked:
  - long-running stability
  - key expiry and re-authentication (node expiry is off in the spike)
  - Headscale upgrades
  - more than one tsnet node per process
- **Denied versus offline.** The dialer can't tell a policy denial from an offline peer: both are a silent drop that ends in the 5 s dial timeout. The UI will have to say "unreachable (policy or offline)" unless we add a policy check against the netmap.
- **Licensing.** Not reviewed by a lawyer; no generated license file yet.

**What would change the decision:**

- tsnet breaking its API or embedding story
- Headscale stalling, in which case the open path moves to NetBird
- the socket API proving too slow for event streaming, which the 1 ms round trip makes unlikely

## Open questions

- **Go floor.** Update AGENTS.md's "Go 1.24+" to "Go 1.27.4 for `go/factory-net` (fetched automatically)", or keep relying on toolchain auto-download? I chose auto-download and recorded it here; the lead decides.
- **WireGuard's UDP port.** tsnet's magicsock binds `0.0.0.0:<port>`, not loopback only, because peers have to reach it. The spike pins ports 58041–58043 to stay inside P0-07's range. AGENTS.md's "bind only to 127.0.0.1" applies to Docker, so I took it not to cover this.
- **Same-user trust on the socket.** Any process of the same user can call WhoIs, expose a port or proxy as the node. That's fine on a worker host where sandboxes run as other users or in containers, but it's worth restating in the sandbox adapter guide (ADR-0004).
- **`/proxy` path versus a standard proxy.** I chose a path-based proxy (`/proxy/http/<host>/<path>`) so the TS side needs no proxy agent. tsnet also offers a SOCKS5 loopback (`Server.Loopback`). If streaming (SSE or WebSocket event sync) needs it, revisit; `httputil.ReverseProxy` already passes streaming responses and upgrades through.
- **Brief references.** The brief cites "the §8 risk row on Tailscale limits". In the current plan that row is in §10, and §8 is the Warp parity map. I used §10.
- **Results files.** `latest.json` is gitignored; the dated run JSON and its log are committed as evidence. Phase 0's e2e gate re-runs `run.sh` and can diff against them.

## P2-F18 follow-up · System backend listeners

The system backend binds inbound listeners to the kernel tunnel interface as
well as the tailnet IP. It uses `IP_BOUND_IF` for IPv4 and `IPV6_BOUND_IF` for
IPv6 on macOS, and `SO_BINDTODEVICE` on Linux. The LocalAPI must report kernel
tunnel mode and the chosen address must belong to a unique, up, point-to-point
interface. Listener creation fails if interface discovery or the socket
option fails, including when the kernel denies permission to bind the device.
The system backend is unavailable on other platforms. The embedded backend
uses its own userspace network stack.

**GO** for interface-bound listeners on macOS and Linux. The Phase 2a live
check still needs to confirm inbound peer traffic through a real system
Tailscale tunnel and refusal on the host's other interfaces.
