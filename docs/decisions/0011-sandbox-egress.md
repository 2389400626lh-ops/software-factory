# ADR-0011 · Docker sandbox egress to the host proxies

| Status | Date | Task | Plan |
| --- | --- | --- | --- |
| Accepted | 2026-11-25 | P1-30 | Architecture plan §5.3 and §5.6 |

## Question

How can an untrusted Docker sandbox clone and push through its git session and call the model proxy while the run token stays outside the sandbox?

## Options considered

| Option | Benefit | Cost |
| --- | --- | --- |
| Per-run internal bridge and a dual-homed gateway | Ordinary HTTP URLs work over TCP | Requires isolating the host bridge and DNS, binding the listener to the correct interface, and arranging a route to the native Linux host's loopback listener. |
| Docker `none` network and private Unix sockets | The sandbox has no external IP route. The existing host listeners can stay on loopback. | Requires a local relay in the runner and one volume per sandbox. |
| Proxy environment variables | Easy to set for cooperative tools | A subprocess can open its own sockets and choose its destination. |

## Decision

Use the `none` network and a socket volume. The provider drops all Linux capabilities, sets no-new-privileges, and gives the sandbox a read-only mount of its run's socket directory. The runner's existing Python 3.12 interpreter listens on the requested ports on sandbox loopback. Its only job is to relay bytes. A workload may replace the relay or open the Unix sockets itself. The Go gateway enforces the same checks in either case. [Docker none network driver](https://docs.docker.com/engine/network/drivers/none/)

Each socket has one immutable destination. The gateway accepts origin-form HTTP GET and POST for that socket's authority and rejects CONNECT, protocol upgrades, request trailers, and other authorities. It pins the HTTP transport destination, disables proxy discovery and streams responses. The provider accepts explicit ports on `host.docker.internal` and `127.0.0.1`. An empty allowlist uses loopback alone. A domain pattern, CIDR, or unmatched binding fails provisioning.

Only the trusted gateway has upstream connectivity. On native Linux it uses the host network to dial `127.0.0.1`. It opens no TCP listener there. On macOS it uses the default bridge and dials Docker Desktop's `host.docker.internal`. Inside the sandbox that name maps to its own loopback. Use the git proxy's `loopback` reach on Linux because its legacy `docker` reach returns a numeric bridge address. A loopback git session works on both platforms without rewriting the session URL. [Docker Desktop host connectivity](https://docs.docker.com/desktop/features/networking/networking-how-tos/)

A trusted worker resolves a run-scoped binding for the exact model authority. Docker sends the configuration to the gateway on stdin, without a TTY. The model proxy receives the token on authenticated requests. The sandbox receives the placeholder. Each supplied `x-api-key` or Bearer header must carry the harness placeholder. The gateway rejects missing, duplicate or invalid credentials on a bound route, and rejects credentials on an unbound git route. It substitutes the bound token immediately before forwarding. There is no credential file, published port, access log or shared control socket. The trusted host services own their assigned ports throughout the lease.

The gateway runs as an unprivileged user in a read-only scratch image, with a digest-pinned Go builder. Its readiness message follows successful binding of every socket. The sandbox and gateway each have a lifetime limit. Stopping or destroying the sandbox removes both containers and the socket volume. A fresh provider reaps containers and volumes belonging to dead workers in its scope, including incomplete allocations.

## Consequences for the agent stage

The worker must build the image, supply the resolver, and mint and revoke the model token outside the sandbox. P1-19 should open a loopback git session, derive its allowlist from the two trusted proxy URLs, and put the model authority and opaque run binding reference in `SandboxSpec.secretBindings`. Reject additional runner or MCP destinations for this two-proxy policy. Keep the git proxy's session URL and the harness placeholder. Both upstream services remain responsible for run authorization, git ref policy, model budgets and the content they return.

## Evidence

The Go tests check forwarding and refusal before an upstream call. The Docker tests run against two ephemeral loopback services. They verify both model header forms, clone and push through `git http-backend`, and confirm the resulting ref on the host. They check the kernel's refusal to route to a peer container, the host bridge and a reserved public address. They scan both containers' inspect data, gateway logs, sandbox environment and exported filesystem for the test binding, and check that the shared volume contains only sockets. They exercise failed provisioning, normal destruction and a real worker `SIGKILL` followed by reaping.

```sh
(cd go/factory-net && go build -o bin/factory-net ./cmd/factory-net)
bash scripts/ci/factory-net-test.sh
source ~/.nvm/nvm.sh && nvm use
SANDBOX_REFERENCE_TESTS=1 bun run test packages/sandbox/test/{docker,gateway}.test.ts
SANDBOX_REFERENCE_TESTS=1 bun test packages/sandbox/test/{docker,gateway}.test.ts
```

On Docker Desktop for macOS, Node 24 and Bun each passed all 19 applicable conformance and gateway cases. The testkit skipped eight unsupported capabilities on each runner. Inside Docker Desktop's Linux VM, a Linux Node 24 worker exercised the host-network path with both model headers and git clone/push to loopback fixtures. A Linux Bun worker also passed the same 19 cases there, including the crash reaper. The scratch image on arm64 was 6.6 MB.

## Not verified

A standalone Linux installation, rootless Docker, remote Docker engines, Podman and Colima were outside the local verification environment. Tests used fake model and git services. Live provider and forge integration requires the lead's run-token and agent-stage wiring.

**GO** for the local Docker agent stage with the two trusted HTTP proxy authorities and a run-scoped model binding.

## P2-F18 follow-up · CONNECT policy

A hostname rule with no port, including a wildcard rule, defaults to port 443.
CIDR rules also match only port 443. For a permitted DNS name, the gateway
checks the full DNS answer and tries the vetted numeric addresses in order.

CONNECT passes the tunnel bytes through without checking TLS SNI. The
allowlist controls the requested CONNECT authority and the destination IP.
A permitted destination on shared infrastructure such as a CDN can also
serve another TLS name and may permit domain fronting. Use this policy where
that destination-level boundary is acceptable.

**GO** for destination-level allowlists under that boundary. Verification
used synthetic DNS and local sockets. Live CDN behavior remains unverified.
