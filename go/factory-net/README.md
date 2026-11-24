# factory-net

The software factory's one Go binary on the network path. Phase 0 ships the **tailnet sidecar**: an embedded Tailscale node ([`tsnet`](https://pkg.go.dev/tailscale.com/tsnet)) that joins a tailnet, either Tailscale's hosted control plane or a self-hosted [Headscale](https://github.com/juanfont/headscale), and gives the TypeScript side a small HTTP API on a Unix socket. It needs no OS-level VPN and no admin rights. The egress proxy and git proxy come later. See [ADR-0005](../../docs/decisions/0005-networking.md).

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
| `ANY /proxy/{http\|https}/{host[:port]}/{path}` | Call a tailnet peer through this node. `host` is a MagicDNS name, a short hostname or a tailnet IP | `forbidden` (not a tailnet address), `not_found` (no such peer), `dial_failed` (refused by policy, offline or not listening), `not_running` |

The wire types are in [`internal/api/types.go`](internal/api/types.go). The golden files in [`internal/api/testdata/`](internal/api/testdata/) are the contract fixtures that `packages/net` (the TS client) also tests against.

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

## Layout

```
cmd/factory-net/     CLI: flags, startup, shutdown
internal/api/        the socket API: handlers, expose (reverse proxy in), proxy (out), wire types
internal/node/       tsnet wiring and the owner-only Unix socket
```
