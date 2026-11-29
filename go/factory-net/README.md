# factory-net

The software factory's one Go binary on the network path. Phase 0 ships the **tailnet sidecar**: an embedded Tailscale node ([`tsnet`](https://pkg.go.dev/tailscale.com/tsnet)) that joins a tailnet, either Tailscale's hosted control plane or a self-hosted [Headscale](https://github.com/juanfont/headscale), and gives the TypeScript side a small HTTP API on a Unix socket. It needs no OS-level VPN and no admin rights. The binary also serves the scoped Git proxy described below. See [ADR-0005](../../docs/decisions/0005-networking.md).

A VPN is never required by the product. This is the opt-in path from architecture plan §5.9, layer 3.

## Build

```sh
cd go/factory-net
go build -o bin/factory-net ./cmd/factory-net    # Go 1.24+ fetches the 1.27.4 toolchain tailscale.com needs
go test ./...                                    # unit tests + an in-process two-node test (~2 s)
../../spikes/net/build-matrix.sh                 # darwin/arm64, linux/amd64, linux/arm64 with sizes
```

## Run a node

```sh
factory-net node \
  --control-url http://127.0.0.1:58080 \   # Headscale; omit for Tailscale's hosted control plane
  --state-dir ~/.factory/net/worker-1 \     # one per node: keys and tailnet state
  --hostname worker-1 \
  --authkey-file ./worker.key \             # or env FACTORY_NET_AUTHKEY / TS_AUTHKEY; first start only
  --expose 80=http://127.0.0.1:8080         # optional: serve a local server on tailnet port 80
```

- The API socket defaults to `<state-dir>/factory-net.sock`, created with mode `0600`.
- Auth keys are read from a file or the environment, never from a flag, because flag values show up in `ps`.
- `--tag tag:worker` advertises a tag. That's for Tailscale's hosted control plane. **Headscale 0.29.7 rejects advertised tags when a node registers with a pre-auth key**, so on Headscale the tags come from the key (`headscale preauthkeys create --tags tag:worker`).
- Log upload to Tailscale is off (`TS_NO_LOGS_NO_SUPPORT`) unless you pass `--upload-logs`.
- `--verbose` prints tsnet's backend logs.

## API

Plain HTTP on the Unix socket. Every error has the same shape and a `Factory-Net-Error: <code>` header:

```json
{ "error": { "code": "not_found", "message": "no tailnet node has address 100.64.0.9:4242" } }
```

| Request | Does | Errors |
|---|---|---|
| `GET /status` | Backend state, self, peers (with `connection`: `direct`, `relay` or `idle`), cert domains, health, exposures | `unavailable` |
| `GET /whois?addr=<ip[:port]>` | Who owns a tailnet address: `kind` (`user` or `tagged`), node, user (`null` for tagged nodes), tags, `capMap` (app capabilities granted by the tailnet policy) | `bad_request`, `not_found`, `not_running` |
| `POST /expose` `{"port":80,"target":"http://127.0.0.1:8080","tls":"none"}` | Serve a loopback HTTP server or `unix:/path` socket on a tailnet port | `bad_request`, `conflict`, `not_running` |
| `GET /expose` | List exposures | |
| `DELETE /expose/{port}` | Stop one | `not_found` |
| `DELETE /data-plane/grants/{id}` with optional `{"maxExpiresAt": <Unix milliseconds>}` | Revoke a worker grant. An unknown ID is held until the supplied deadline, capped at seven days from receipt. A first bodyless revoke for an unknown ID holds it for 6 hours and 10 minutes. | `bad_request`, `unavailable` |
| `ANY /proxy/{http\|https}/{host[:port]}/{path}` | Call a tailnet peer through this node. `host` is a MagicDNS name, a short hostname or a tailnet IP | `forbidden` (not a tailnet address), `not_found` (no such peer), `dial_failed` (refused by policy, offline or not listening), `not_running` |

The wire types are in [`internal/api/types.go`](internal/api/types.go). The golden files in [`internal/api/testdata/`](internal/api/testdata/) are the contract fixtures that `packages/net` (the TS client) also tests against.

Tailnet exposures check the connection's WhoIs identity before forwarding. The data plane also requires a worker capability and a matching lease grant.

### Identity on exposed servers

A request forwarded from the tailnet to an exposed server carries `Factory-Net-Remote-Addr: <caller tailnet ip:port>`. factory-net strips any incoming `Factory-Net-*` headers first, so a peer can't spoof it. The server passes that address to `GET /whois` to learn who is calling:

```ts
import { callerAddress, createNetClient } from "@agentrail/net";
const net = createNetClient({ socketPath });
const who = await net.whois(callerAddress(req.headers)!);
// who.value.kind === "tagged" -> a worker; "user" -> a person, with who.value.user.loginName
```

Responses relayed through `/proxy` have `Factory-Net-*` headers removed, so only factory-net's own errors carry `Factory-Net-Error`.

### TLS

`tls: "none"` (the default) serves plain HTTP inside the tailnet. WireGuard already encrypts every packet and authenticates both ends with node keys, and WhoIs identity is bound to those keys. `tls: "tailnet-cert"` uses `tsnet.ListenTLS`, with a certificate the control plane issues. That needs Tailscale's hosted control plane with MagicDNS and HTTPS enabled; Headscale issues no certificates. ADR-0005 explains the choice.

## Git proxy

`factory-net node` serves the Git control routes on its existing socket, including before tailnet login. To run Git on its own, use `factory-net git-proxy --socket /path/in/private-dir/git.sock`. Both modes accept `--git-port` (default 0, assigned by the OS), `--git-max-pack-bytes` (default 33554432) and `--git-docker-gateway`.

| Unix socket request | Result |
|---|---|
| `POST /git/sessions` | Send `runId`, `stage`, `repo`, `upstream`, `pushRefs`, `reach`, `expiresAt` and `credential: {token, expiresAt}`. Returns `{id, remoteUrl, expiresAt}`. Times are epoch milliseconds. |
| `PUT /git/sessions/{id}/credential` | Replace the credential with `{token, expiresAt}`. |
| `GET /git/sessions/{id}/pushes` | The session's ref updates and outcomes in completion order. |
| `DELETE /git/sessions/{id}` | Cancel in-flight upstream requests, revoke the grant and release its audit records. Repeating the request succeeds. |

Pass `createGitProxyClient({socketPath})` to the workflow. The client obtains and refreshes credentials outside the sandbox. Read the push records before closing. The client retries a failed revocation until the socket confirms deletion or the locally known session lifetime ends. An expired session's records are available for one hour or until deletion. Sessions and records live in memory. Restarting the proxy revokes all grants. Reopening the same live attempt with the same scope and expiry returns its existing remote.

The owner-only socket supplies the trusted upstream origin and repository. The proxy requires HTTPS except for a numeric loopback test origin. The upstream path must match the repository slug. The returned capability URL is the sandbox's Git remote. Treat the entire URL as a secret, including in Git diagnostics and command transcripts.

- **Loopback and SSH.** Git listens on `127.0.0.1`. For a remote sandbox, reverse-forward its loopback port to the returned host loopback port. Forwarding the same port lets the sandbox use the returned URL verbatim.
- **Docker Desktop on macOS.** Docker sessions use `host.docker.internal` and the host loopback listener.
- **Native Docker on Linux.** On the first Docker session the proxy opens a second listener on the private IPv4 address of `docker0`. For a custom bridge, pass that bridge's host gateway address with `--git-docker-gateway`. The returned URL uses that address and the actual listening port. Only Docker sessions work on the bridge listener. Configure the host firewall to permit the sandbox network to reach that port. Both listeners bind a specific address.

Fetches support Git protocol v2. Pushes from shallow clones carry their validated shallow boundary declarations to the forge. Before forwarding a push, the proxy parses the command list, checks every ref and buffers the bounded pack. Four packs can be buffered concurrently. The command list is limited to 1 MiB and fewer than 1024 updates. Pushing requires report-status support. The proxy declines push options, signed push commands and other unknown command forms. It builds a Git status report from confirmed upstream per-ref outcomes, and suppresses forge diagnostics and headers. An `upstream_error` records an unconfirmed outcome, including a connection lost after forwarding. Reconcile the upstream ref before retrying an ambiguous push.

To exercise container reachability, set `FACTORY_NET_TEST_DOCKER_IMAGE` to an existing local image with `sh` and `git`, then run `go test -count=1 -run TestDockerReach ./internal/gitproxy` in this module. The test starts and removes `sf-p1-20-git-reach`.

## Layout

```
cmd/factory-net/     CLI: flags, startup, shutdown
internal/api/        the socket API: handlers, expose (reverse proxy in), proxy (out), wire types
internal/gitproxy/   scoped Git sessions, pkt-line validation and smart HTTP traffic
internal/node/       tsnet wiring and the owner-only Unix socket
```

## Sandbox egress gateway

`factory-net gateway` accepts a single run configuration on stdin and serves HTTP on a private Unix socket per allowed authority. Docker starts it through the sandbox provider. The image includes just this subcommand and uses the same Go handler as the full sidecar. The provider supplies its configuration and secrets after creating the containers. See the [Docker provider setup](../../packages/sandbox/README.md#docker-egress-for-agent-runs) and [ADR-0011](../../docs/decisions/0011-sandbox-egress.md).
