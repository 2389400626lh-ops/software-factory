# ADR-0004: Sandbox interface and adapter conformance

- **Status:** accepted
- **Date:** 2026-11-24
- **Task:** P0-06 · **Author:** Codex (GPT-6.2 Sol)
- **Plan sections:** [architecture plan](../architecture-plan.md) §2.5, §5.3, §5.6

## Question

What sandbox contract should external provider adapters implement, and where should the factory use ComputeSDK?

## Options considered

| Option | For | Against |
| ------ | --- | ------- |
| Own the interface and build reference adapters directly | The worker can rely on tested streaming, termination, file, and Git semantics. Provider-specific policies remain visible. | Each adapter implements and tests its own translation. |
| Wrap ComputeSDK as the universal provider | One bridge could reuse provisioning adapters for much of ComputeSDK's roughly 80-provider catalog. | A common method name doesn't guarantee streaming, isolated files, termination, or policy enforcement. Each provider and execution tier needs its own conformance result. |
| Require an in-box daemon for all adapters | A daemon can standardize process and file operations while provider SDKs handle allocation. | Adds image bootstrap and another runtime component to every box. Provider-specific network, snapshot, and resource policies still need adapters. |

## Evidence

- The [reference fixture](../../packages/sandbox/fixtures/check.sh) runs `bun run check` against all three adapters under Node 24.22.3 and Bun 1.2.15. Each runtime reported 33 passes (31 sandbox cases and two existing contract cases) and 29 skips. The shared suite tests cancellation in the execution environment, independent concurrent commands, live delivery of 2 MiB on each output stream, binary file and tar transfers, lifecycle and TTL, and base-SHA recovery with an independent artifact commit. Docker also proves a deny-all sandbox has no route to an external IPv4 address. The other optional capability cases report explicit skips.
- Read ComputeSDK at [f1435408dc3cf8873644ecc6977e2ec96a81d1b8](https://github.com/computesdk/computesdk/tree/f1435408dc3cf8873644ecc6977e2ec96a81d1b8/packages). Its repository is [MIT licensed](https://github.com/computesdk/computesdk/blob/f1435408dc3cf8873644ecc6977e2ec96a81d1b8/LICENSE). The package tree also includes core and non-sandbox packages, so catalog breadth is approximate. The comparison used upstream documentation and package metadata.

### ComputeSDK bridge fidelity

| Surface | Bridge assessment |
| --- | --- |
| Provisioning and listing | ComputeSDK's direct adapters offer shared create, lookup, listing, and destroy hooks. A bridge could share most mapping code. Image selection, labels, enforceable TTL, and resource limits still need per-provider verification. Gateway-backed configurations have additional dependencies. |
| Exec | ComputeSDK's required `runCommand` yields a buffered result. Its documented higher-level process API selects native hooks, a stateful shell process runtime, or opt-in `daemond`. Native hooks are the closest fit. Shell polling adds latency, calls and in-box logs, and depends on utilities and a filesystem shared across commands. A provider with ephemeral commands can fall back to output delivered only on exit. That fails this kit. A bridge must prove live separate byte streams, argv/env/cwd handling, and in-box cancellation for each transport. |
| Files and Git | Provider filesystem methods and shell emulation vary. Validate binary and streamed tar transfers and the Git tree recovery test. A command-only runtime with state reset between execs can't satisfy the workspace contract. |
| Ports and lifecycle | URL availability, visibility, stop semantics, and snapshots vary. For example, the published Cloud Run adapter describes `getUrl` as unsupported. Map a capability only when its semantics meet the worker contract. |
| Network and resources | The SDK documents an egress shim on the daemon tier. Test enforcement at the actual egress boundary before claiming deny-all, allowlists, or credential brokering. Snapshot fidelity, GPU, and persistent volume semantics stay provider-specific. |

Sources for this assessment are the pinned [ComputeSDK provider documentation](https://github.com/computesdk/computesdk/blob/f1435408dc3cf8873644ecc6977e2ec96a81d1b8/packages/provider/README.md) and the [Cloud Run adapter guide](https://www.computesdk.com/blog/how-to-run-a-google-cloud-run-sandbox).

## Decision

**GO** with the factory-owned contract, adapter kit, and local, Docker, and SSH references. Use Git commit rehydration as the portable cross-provider path. **NO-GO** for a universal ComputeSDK dependency in Phase 0. In Phase 2–3, one optional bridge can reduce provisioning work across a subset of the catalog. Start with a single direct provider, run conformance on its selected execution tier, and enable subsequent providers individually. Choose a native integration for the first cloud adapter if it gives predictable process and policy semantics.

## Consequences

- The contract covers worker provisioning and process/filesystem lifecycle. Worker scheduling, building a devcontainer image, and brokering egress credentials belong outside the adapter kit.
- The reference SSH adapter runs on a pre-provisioned host. Both it and the local adapter report `direct` isolation. Native Docker deny-all disables external networking. Domain/CIDR enforcement and credential injection belong to later egress work.
- Exit streams and kill are portable. The reference implementations use a Python process-group supervisor and streaming file transport, so their environments require Python 3.12+. The SSH transport uses a control pipe to request termination and pins the host key.
- The lead must regenerate the workspace lockfile when integrating this package. The fixture runs as a standalone script and can also be called from CI.

## Not verified

Hosted providers, ComputeSDK execution in practice, recovery after worker loss, Podman and other Docker-compatible daemons, Linux/amd64 and Windows clients, and production egress or credential flows. Verification uses synthetic commands and local fixtures on a macOS ARM worker with Linux ARM containers.

## Open questions

- Decide whether the worker should require server-side expiry in hosted pools and how to reconcile orphaned reference allocations after worker restart. Phase 0 expiry and listing are worker-local.
- Decide whether the harness seam needs streaming stdin or signal selection. The Phase 0 sandbox seam uses no command stdin and a single termination operation.
- Decide if exposed endpoints need access-scope options, and whether egress flags should list modes instead of relying on adapter documentation and explicit rejection.
- Decide whether archive extraction needs transactional replacement. The current API streams extraction into the workspace and can leave partial contents on archive failure.

**Phase 0 verdict: GO** for the factory-owned sandbox contract and references. A future ComputeSDK bridge is conditional on a passing suite for each provider configuration.
