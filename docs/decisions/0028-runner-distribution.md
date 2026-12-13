# ADR-0028: Unified cross-platform CLI and 1-click runner distribution

- **Status:** accepted (with conditions)
- **Date:** 2026-12-06
- **Task:** DIST-PR1 · **Author:** Antigravity (Gemini)
- **Plan sections:** docs/architecture-plan.md §5.10, §5.11, §8; docs/release.md; ADR-0007

## Question

How should Software Factory distribute the CLI and local/remote runners so users can install and connect a runner with one command (or one click) on macOS, Linux (glibc and musl/Alpine), Windows, Docker/Kubernetes, and cloud sandboxes—without cloning this repository or pre-installing Bun?

## Options considered

| Option | For | Against |
| ------ | --- | ------- |
| Source checkout (`git clone` + `bun install` + `bun apps/hosted/src/runner-cli.ts`) | Already exists in `apps/hosted` | High friction; requires git, Bun ≥ 1.4.5, full monorepo checkout, manual `--repo-dir` editing, and exposes raw bearer tokens in shell history |
| Standalone pure-JS npm package for hosted runner only | Small bundle (~10 KB), zero native signing needed, works on Node ≥ 22 | Splits hosted runner from `factory` CLI (`factory worker` / `factory up`); requires Node pre-installed; does not cover `factory-net` or zero-prereq containers/VMs |
| Unified standalone `factory` CLI binary (8 OS/arch/libc targets) + multi-arch OCI image + multi-channel front-doors (`agentrail-factory` npm `optionalDependencies`, `https://get.agentrail.co`, Homebrew, Winget, GHCR, Mac app deep link) | One binary and one runner lifecycle across solo, team, hosted, and sandbox modes; zero Node/Bun runtime drift; works behind corporate proxies (`optionalDependencies`, no `postinstall`); fits ADR-0007 | Larger binary downloads (~35 MB gzipped); requires Apple Developer ID notarization and Windows Authenticode signing before public GA |

## Evidence

- [ADR-0007](0007-runtime.md) established `bun build --compile` as the primary binary distribution with Node 24 as the workspace/fallback runtime, and noted that published npm packages cannot rely on Node type stripping under `node_modules`.
- [scripts/release/build.ts](../../scripts/release/build.ts) and [.github/workflows/release.yml](../../.github/workflows/release.yml) already build deterministic `factory` + `factory-net` release archives with `SHA256SUMS` and SLSA provenance attestations for 4 targets (`darwin-arm64`, `darwin-x64`, `linux-x64`, `linux-arm64`).
- [apps/hosted/src/runner-cli.ts](../../apps/hosted/src/runner-cli.ts) and [apps/hosted/src/runner-prepare.ts](../../apps/hosted/src/runner-prepare.ts) have zero third-party runtime dependencies (only `node:*` built-ins and Web `fetch`/`AbortSignal`), making them cleanly extractable into a runtime-neutral workspace package (`@agentrail/hosted-runner`) shared by `apps/hosted` and `packages/cli`.
- [packages/runner-native/README.md](../../packages/runner-native/README.md) defines native macOS (`Virtualization.framework`) and Windows (`Hyper-V` / `WSL2`) isolation backends that the unified runner binary can bind on non-Docker hosts.

## Decision

**GO WITH CONDITIONS:** Ship one canonical `factory` binary (and one multi-arch runner OCI image) built once per release tag and distributed through every platform's native front-door:

1. **Unified runner package & CLI (PR-1, PR-2):** Extract the hosted runner runtime into `@agentrail/hosted-runner` (zero third-party runtime deps, cross-platform Windows/POSIX tool resolution, explicit isolation modes `docker | native | preisolated`, graceful `SIGTERM`/`SIGINT` drain) and expose it as `factory runner` inside `@agentrail/cli` with an auto-managed workspace cache so `--repo-dir` is optional.
2. **Secure enrollment & OS Keychain (PR-3):** Replace raw long-lived `sfr_*` tokens on the command line with interactive browser device-code login (`factory runner login`) and single-use short-lived enrollment tokens (`sfe_*`, `factory runner enroll`) persisted in the OS credential store. Keep `FACTORY_RUNNER_TOKEN` env-var auth for ephemeral stateless sandboxes.
3. **8-target binary matrix + OCI image (PR-4, PR-5):**
   - Binaries: `darwin-arm64`, `darwin-x64`, `linux-x64`, `linux-arm64`, `linux-x64-musl`, `linux-arm64-musl`, `windows-x64`, `windows-arm64` (`.tar.gz` on Unix, `.zip` with `.exe` on Windows).
   - Multi-arch OCI image: `ghcr.io/agentrail-co/factory-runner` (`linux/amd64`, `linux/arm64`) for Docker, Kubernetes, CI, and cloud sandboxes (`FACTORY_PREISOLATED=1`).
4. **Native 1-command distribution channels (PR-6, PR-7):**
   - **npm (`agentrail-factory`):** Unscoped meta-package with 8 platform `optionalDependencies` (`agentrail-factory-{darwin,linux,win32}-*`), zero `postinstall` scripts, published via npm OIDC Trusted Publishing.
   - **Zero-prereq installers (`https://get.agentrail.co`):** POSIX `install.sh` (auto-detecting OS, arch, and glibc vs musl) and PowerShell `install.ps1`, both verifying `SHA256SUMS` and supporting `--enroll` + `--service`.
   - **OS package managers:** Homebrew tap (`agentrail-co/homebrew-tap`) and Winget manifests generated automatically per tag.
5. **Daemon lifecycle, self-update & 1-click UI (PR-8, PR-9):** Add `factory runner service` (`launchd`, `systemd`, Windows Service/Task Scheduler), `factory upgrade`, OS-aware 1-command setup tabs in `LocalRunnerSetup.tsx`, and an `agentrail://connect-runner` deep link in `apps/mac`.
6. **Production signing condition (PR-10):** Before public GA, macOS artifacts must be signed with an Apple Developer ID Application certificate and notarized via `notarytool`, and Windows executables must be Authenticode-signed with timestamping.

## Consequences

- `apps/hosted/src/runner-cli.ts` and `apps/hosted/src/runner-prepare.ts` become thin compatibility shims over `@agentrail/hosted-runner` while callers migrate to `factory runner`.
- `scripts/release/` expands from 4 targets to 8 (adding Alpine/musl and Windows) and adds npm staging, Homebrew formula generation, Winget manifest generation, and container publishing.
- Enterprise-only packages (`@agentrail/transport-nats`, `@agentrail/sandbox-kubernetes`, `@agentrail/orchestrator-temporal`) remain excluded from `@agentrail/cli` and `@agentrail/hosted-runner` so the solo import graph invariant (`scripts/ci/phase5-import-graph.test.ts`) continues to hold.

## Not verified

- Real Apple Developer ID signing/notarization and Gatekeeper acceptance on quarantined macOS downloads (deferred to PR-10 once Apple Developer credentials are configured).
- Real Windows Authenticode signing and SmartScreen reputation on Windows 11 x64/arm64 (deferred to PR-10).
- Live npm Trusted Publishing (OIDC) and automated Homebrew/Winget PR publication (requires external registry and tap setup during PR-6/PR-7).
- Live Windows 11 native host execution of `claude.cmd` / `codex.cmd` and Docker Desktop bind mounts (unit-tested via injected platform/exec seams in PR-1; live Windows verification runs in PR-4 CI and PR-10 matrix).

## Open questions

- If ephemeral microVM cold starts later require a runner binary smaller than Bun's ~90–115 MB footprint, a thin static Go runner shim (reusing `go/factory-net`'s toolchain and speaking the same `/api/hosted/runner/*` HTTP protocol) can be added without changing the protocol or enrollment UX.
