# Sandbox adapter kit

`@agentrail/sandbox` is the worker's interface for provisioning a workspace, streaming commands, moving files, and releasing the workspace. Install it as a workspace dependency. The TypeScript entry points run on Bun and Node 24.

| Import | Purpose |
| --- | --- |
| `@agentrail/sandbox` | Provider, sandbox, process, and capability types |
| `@agentrail/sandbox/testkit` | Shared conformance suite |
| `@agentrail/sandbox/local` | Host subprocesses in a temporary directory, with **no isolation**. Trusted local development only |
| `@agentrail/sandbox/docker` | A disposable container per sandbox. CPU and memory limits, network isolation and a per-run host proxy gateway |
| `@agentrail/sandbox/ssh` | Workspaces on a pre-provisioned OpenSSH host with strict host-key checking. Use a dedicated trusted host or account. An SSH directory provides no per-run isolation |
| `@agentrail/sandbox/e2b` | E2B cloud microVMs with a server-enforced lease, network policy and HTTPS port URLs |

## E2B

Construct `new E2BSandboxProvider({ apiKey, template })` or supply the worker's `E2B_API_KEY`. The template needs Python 3.12+, writable `/tmp`, and envd with `CloseStdin` support. `SandboxSpec.image` selects an E2B template. The adapter uses the sandbox control API and Connect JSON over HTTPS for envd. Workspace-relative file and tar operations use the same in-box helpers as Docker and SSH. A filesystem snapshot can initialize a fresh microVM with the same workspace at `/home/user/agentrail-workspace`.

Omitting a network policy disables internet egress. Allowlist entries use E2B destination syntax (IP addresses, CIDRs or domain names). Requesting ports enables E2B public traffic for the sandbox. E2B applies that setting sandbox-wide. The adapter returns URLs only for declared ports. Stop releases the cloud allocation immediately and retains a stopped handle until destroy or expiry.

## Contract

- The worker pulls leases and resolves `devcontainer.json` and the runner overlay before provisioning. Pass the resolved image, resource settings, non-secret environment, labels, TTL, and network requirements to `create`. The worker owns image builds, runner setup and verification commands. The provider owns allocation and cleanup. Reject unsupported settings so the worker can choose a compatible provider.
- Pass executable and arguments separately. `cwd` and file paths are relative to the workspace. An exec's non-secret environment overrides the creation environment. Use `envMode: "replace"` to pass the entire child environment. Pass a string or bytes as `stdin`. The command receives UTF-8 bytes for strings and EOF after the input, or immediate EOF when input is absent.
- Start consuming both byte streams concurrently. Chunk boundaries carry no meaning. Await `exit` and both drains to capture all output. `kill(signal)` sends SIGINT, SIGTERM, or SIGKILL at the execution site and waits for exit. `kill()` sends SIGTERM. A caller can escalate while an earlier call waits for an unresponsive command. Repeated requests for the same signal have no additional effect. A timeout, `stop()`, or `destroy()` can force termination. Callers that leave streams unconsumed during cancellation can lose their buffered output.
- File writes create parent directories. Listings contain immediate child names in lexical order. Stream tar contents relative to the requested directory and reject archive entries that escape the destination. Complete transfers before stopping the workspace.
- `list` matches all supplied label pairs. `stop` ends execution and keeps the handle listed. `destroy` frees the allocation and is safe to repeat, including concurrently. TTL bounds workspace lifetime from creation. Prefer provider-enforced expiry on hosted plans so cleanup also works when a worker is lost.
- Advertise features supported by the configured provider, such as snapshot, pause/resume, exposed ports, GPU, and persistent volumes. Document the supported egress modes. Docker supports `allow-all` (the default bridge), `deny-all` (loopback only) and `allowlist` for exact local HTTP proxy authorities. A configured `resolveSecret` enables the Docker provider's `secretInjection` capability.
- Before a human wait, publish the Git commit and save the harness session bundle. Destroy the sandbox. A later stage clones the recorded base SHA and applies the artifact commit. The conformance suite proves this by exporting independent Git bundles and comparing the reconstructed Git tree hash. Production workers will transfer commits through the Git proxy.

## Docker egress for agent runs

Build the trusted gateway image on the worker's local Docker engine. Pass `gatewayImage` to select a different local tag or image ID.

```sh
docker build -f go/factory-net/Dockerfile.gateway -t agentrail-egress-gateway:local go/factory-net
```

Set `network` to `{ mode: "allowlist", allow: [modelAuthority, gitAuthority] }`. Each authority is `host.docker.internal:<port>` or `127.0.0.1:<port>`. The host services listen on loopback. Use `reach: "loopback"` for the git proxy on both platforms. Keep the session path intact. Configure the model binding as `secretBindings: [{ name: runBindingRef, host: modelAuthority }]`. The provider's `resolveSecret({name, host})` resolves that run's reference for that specific model authority. Return `undefined` for unknown references or authorities. The harness receives its usual placeholder. The gateway supports the model and git proxies' HTTP GET and POST requests, including streaming responses.

Both `deny-all` and `allowlist` use a sandbox with Docker networking disabled. A nonempty allowlist adds a private volume containing one Unix socket per allowed port. Docker mounts it read-only in the sandbox. A loopback relay lets clients use ordinary HTTP URLs. The gateway checks the destination and credentials even when a client connects directly to a socket. The provider releases the gateway with the sandbox and reaps abandoned allocations by worker scope and owner label. [ADR-0011](../../docs/decisions/0011-sandbox-egress.md)

## Run the reference suites

The local adapter requires a POSIX host with `sh`, Python 3.12+ and Git. The Docker adapter needs a Docker CLI and daemon. Its image must have `sleep`, `mkdir`, Python 3.12+ and a writable `/tmp`. The SSH adapter needs a local OpenSSH client, a remote POSIX shell and Python 3.12+, a private identity file and a trusted known-hosts file. Conformance images also need Git and standard POSIX utilities such as `head` that can read byte counts.

```sh
source ~/.nvm/nvm.sh && nvm use
bun install
bun run check
packages/sandbox/fixtures/check.sh
```

`bun run check` runs the local sandbox and harness suites. The fixture script reports a skip if the Docker CLI or daemon is unavailable. With Docker, it builds the reference image with Node 24 for the fake harness, starts `sshd` at `127.0.0.1:57122`, and reruns the full check with the Docker and SSH suites enabled. It generates a temporary Ed25519 identity, mounts its public key, pins the generated server host key, and tears down Compose on exit. The private key stays in a temporary directory until cleanup.

The reference providers use a process-local registry for listings and TTL. After a worker crash, reconcile its allocations before reusing the host. Use Docker for work that needs a container boundary. The local and SSH references are for trusted workloads.

## Add a cloud adapter

1. Copy [`adapters/_template/index.ts`](adapters/_template/index.ts) and implement `SandboxProvider` against the provider's SDK or API. Your worker obtains credentials through its environment or secret store and passes them to the provider factory. Keep credentials out of `SandboxSpec.env`, command arguments, container files, and logs.
2. Normalize command streaming, stdin and EOF, environment replacement, signaling, binary file transfers, and lifecycle. Use native APIs where they preserve the contract. Keep signal delivery independent of the input stream handed to the command, and allow escalation while a prior signal call is awaiting exit. With a shell transport, quote every argv element and avoid a PTY so stderr stays separate. When setup fails after allocation, release the instance before returning the failure. Map SDK errors to sanitized messages. Use `SandboxError` for invalid specs, unsupported operations, unavailable backends, and closed workspaces.
3. Copy [`adapters/_template/conformance.ts`](adapters/_template/conformance.ts) to `packages/sandbox/test/<provider>.test.ts` and update its import. Pass the test file's `describe` and `it` from Vitest, a provider factory, and any test boot spec. Passing the registration functions from each file lets Bun register each suite under the correct test file. The kit checks advertised flags and explicitly skips unsupported capabilities. Supply a `capabilityChecks` entry with `verify(sandbox, provider)` and any required `spec` overrides for each enabled flag. Increase `caseTimeoutMs` if provisioning needs more time.
4. Load provider credentials into your shell environment from a secret store, then opt in to the live suite. The example uses `EXAMPLE_SANDBOX_API_KEY` and fails on a missing key when explicitly enabled.

```sh
source ~/.nvm/nvm.sh && nvm use
EXAMPLE_SANDBOX_TESTS=1 bun run test packages/sandbox/test/example.test.ts
EXAMPLE_SANDBOX_TESTS=1 bun test packages/sandbox/test/example.test.ts
```

## CI for provider adapters

Run the reference script on a Docker-capable runner with no provider credentials. Public and fork PRs run offline reference and fake-client checks. Run live suites only from trusted, reviewed revisions in a protected CI environment, with a dedicated provider test account, scoped short-lived credentials where available, quotas, and server-side TTL. Inject the credential into the test step's environment, disable shell tracing and SDK debug/request logging, and keep raw provider events and process artifacts out of uploaded logs. A live lane that is enabled must fail on a missing credential. Tear down test allocations in the suite and use provider-side expiry to cover job cancellation. See [ADR-0004](../../docs/decisions/0004-sandboxes.md) for the Phase 0 decision and ComputeSDK comparison.

## Open questions

- The harness bridge passes cwd through as a workspace-relative path. Callers supply paths in the sandbox's coordinate system. Add absolute workspace paths only if a provider can resolve them consistently.
- Sandbox exit results carry a reason and code. Harness diagnostics use a null signal name with this bridge. Add signal names to sandbox exit results if a provider-independent use case needs them.
- The reference supervisor buffers the one-shot input before it launches a command. Consider a streaming input API if workloads need to pass large files over stdin.
