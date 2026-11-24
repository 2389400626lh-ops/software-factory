# ADR-0007: Bun-compiled binaries as the main distribution, Node 24 as the fallback

- **Status:** proposed
- **Date:** 2026-11-24
- **Task:** P0-09 · **Author:** Claude Sonnet 5.5
- **Plan sections:** docs/architecture-plan.md §5.11 (stack summary), §8 (TypeScript stack gaps), §9 (Phase 0)

## Question

Can the TypeScript stack ship as a single `bun build --compile` binary (macOS arm64, Linux x64 and arm64) and also run unchanged on Node 24? What does it cost in size, startup time and memory, and which rules keep the code runtime-neutral?

## Options considered

| Option | For | Against |
| ------ | --- | ------- |
| Bun-compiled binary (main), Node 24 (fallback) | One file to install. About 100 ms cold start. Every dependency in the spike works. | Binary is 60–112 MB. Bun's test runner and Vitest are not interchangeable. Bun 1.2.15 macOS output needs re-signing. |
| Node 24 only (`npx factory`, or Node SEA) | One runtime. Fully supported by Vitest and Vite. | No single-file story without SEA. About 2× slower start. Users need Node installed. |
| Go rewrite of the coordinator | Small static binary | Contradicts §5.11 and the whole TypeScript plan |

## Evidence

Spike: [spikes/runtime](../../spikes/runtime). Reproduce with `source ~/.nvm/nvm.sh && nvm use && bash spikes/runtime/scripts/spike.sh [path-to-bun]`. It builds the three binaries into `spikes/runtime/.out` (git-ignored), runs the macOS one natively, runs the Linux ones in Docker (`debian:bookworm-slim`, containers `sf-p0-09-*`, port 59110 on 127.0.0.1), and runs the same source on Node 24.

The app uses Hono, SQLite behind one `SqliteDb` interface (`sqlite.bun.ts` on `bun:sqlite`, `sqlite.node.ts` on `node:sqlite`), Kysely (a small custom dialect over that interface), Ajv, `yaml`, `@agentrail/contracts` from the workspace, and dockerode (which pulls in ssh2 and its optional native modules). `--selftest` drives every route in-process: YAML in, Ajv validation (good and bad documents), a Kysely insert and select, a contracts call, and a Docker `version` call. It passes on every target below.

Host: Apple M-series, macOS (Darwin 27.2), Docker Desktop 29.9.3 (arm64). Cold start is wall time of `--selftest`, 10 runs, sorted; the median is the 5th–6th value.

### Compiled binaries

| Bun | Target | Size | Cold start (median, ms) | RSS |
| --- | ------ | ---- | ----------------------- | --- |
| 1.2.15 | darwin-arm64 (native) | 60.3 MB | 123 | 84 MB |
| 1.2.15 | linux-arm64 (Docker, native arch) | 97.3 MB | 154 | 90 MB |
| 1.2.15 | linux-x64 (Docker, emulated) | 103.6 MB | 1,100 (emulation) | 135 MB |
| 1.4.5 | darwin-arm64 (native) | 91.8 MB | 102 | 69 MB |
| 1.4.5 | linux-arm64 (Docker, native arch) | 111.9 MB | 107 | 76 MB |
| 1.4.5 | linux-x64 (Docker, emulated) | 111.9 MB | 1,050 (emulation) | 118 MB |

- A `console.log("hi")` binary is 57.2 MB on Bun 1.2.15, so the runtime is nearly all of the size. Our dependencies add about 3 MB on macOS.
- The x64 numbers run under QEMU/Rosetta emulation on an arm64 host. Only the size, and the fact that it works, mean anything. Real x64 timing needs an x64 machine.
- Serve mode works in a container: `--serve 59110 0.0.0.0`, then `curl 127.0.0.1:59110/health` returns `{"ok":true,"runtime":"bun"}` and `/validate` returns `{"ok":true,"errors":[]}`.
- **Ajv works in the compiled binary.** `new Ajv().compile()` generates code with `new Function`, and both the good and bad documents validate with correct error output. No standalone precompiled validators are needed. (They are still worth considering for startup time and for CSP-restricted environments, but nothing forces them.)
- **dockerode, ssh2 and their optional native deps bundle cleanly** (640 modules, no build warnings). The compiled darwin binary talked to the real Docker socket (`docker.version()` returned ok). The Linux binaries load the SDK and report a clean `ENOENT` when no socket is mounted.
- **Cross-compilation needs the network** the first time: `bun build --compile --target=bun-linux-x64` downloads the target runtime (~30 MB) from the Bun releases.
- **Bun 1.2.15 bug on macOS arm64:** the compiled binary has an invalid ad-hoc signature (`codesign --verify`: "invalid signature (code or signature have been modified)") and the kernel kills it on launch (exit 137, no output). This happens even for a hello-world binary. `codesign --remove-signature <bin> && codesign -s - <bin>` fixes it. Bun 1.4.5 output launches without re-signing. `spike.sh` re-signs when needed.

### Same source on Node 24 (v24.22.3)

- `node spikes/runtime/src/main.ts --selftest` runs the TypeScript source directly via type stripping. All checks pass. Median wall time is 240 ms and RSS is 116 MB, against 185 ms for `bun src/main.bun.ts` and 123 ms for the compiled binary.
- **Workspace packages exporting `src/index.ts` work.** Bun links workspaces as symlinks (`node_modules/@agentrail/contracts -> ../../packages/contracts`). Node resolves symlinks to their real path, `…/packages/contracts/src/index.ts`, which is not under `node_modules`, so type stripping applies. `import.meta.resolve("@agentrail/contracts")` confirms the real path.
- **The failure mode is a real copy.** If the package ends up physically under `node_modules` (a published tarball, `npm pack`, `bun install` with a copying linker, Docker `COPY node_modules`), Node throws `ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING` (reproduced). Bun does not care. So the `npx factory` fallback must ship built JavaScript, or run only from a workspace checkout. Source-export packages are fine inside this repo only.
- Node needs `node:sqlite` (stable enough in 24: no flag, `ExperimentalWarning` only on older 22.x) and a separate entry file. Node uses `@hono/node-server` where Bun uses `Bun.serve`. Everything else is shared.

### Test runners

- **`bun --bun vitest run` fails, confirmed** on Bun 1.2.15 and 1.4.5 with the default forks pool: `TypeError: child.channel?.unref is not a function` (Vitest's `startWatchdog`).
- On **1.2.15** the threads and vmThreads pools run the tests, then hang: `Timeout terminating threads worker … close timed out after 10000ms`, and Vitest exits 1 ("something prevents 2 Vite servers from exiting").
- On **1.4.5** `--pool=threads` and `--pool=vmThreads` pass (2/2 tests, exit 0, no hang). The forks pool still fails, and forks is Vitest's default. So `bun --bun vitest run --pool=threads` is viable from Bun ≥ 1.4, but we have no reason to prefer it over Node.
- `bun test` runs files that `import { describe, it, expect, vi } from "vitest"`. Bun remaps the import to `bun:test`. Both runners pass the existing contracts test (2 tests). Gaps: `bun test` has no `vi.mock` hoisting, no Vitest config, `projects`, coverage provider or `vi.useFakeTimers` parity, and it silently implements only the part of the `vi` API it chose to. It is a second implementation of the same API, not Vitest.
- **Is `bun test` with `vitest` imports safe long-term? Yes, as a smoke check of runtime neutrality, not as the primary runner.** Keep Vitest on Node as the authoritative suite, and keep the AGENTS.md subset rule (`describe`, `it`, `expect`, `beforeEach`/`afterEach`, `vi.fn`, `vi.spyOn`, no `vi.mock`). Test files must also pass on Bun, which is what catches `Bun.*` and `node:*` drift. Don't write tests that depend on Vitest-only features. Do not use `bun --bun vitest`.

### Web app build (apps/web, React 19 + Vite 8)

`vite build` produces identical output (`index-PsMAacOF.js`, 236.13 kB) in about 50–70 ms in all of: `bunx --bun vite build` (Bun 1.2.15), `bunx vite build` (Node via the shebang), `node node_modules/vite/bin/vite.js build` (Node 24), and `bun --bun x vite build` (Bun 1.4.5). Nothing needed changing. `bunx vite` without `--bun` runs on Node, since Vite's bin has a Node shebang. That's fine, and it is the safer default for the dev server.

### Latest Bun

The latest stable release is **1.4.5** (published 2026-11-19; the repo's `@types/bun` is already `^1.4.5`). Installed here: 1.2.15 (the global install was not touched; 1.4.5 was installed into a scratch directory with `npm i bun@1.4.5`). Upgrading changed these results:

- darwin binary launches without re-signing (fixed);
- Vitest threads/vmThreads pools no longer hang (forks still broken);
- cold start about 15–30% faster and RSS 10–20% lower;
- **binary size grew:** 60 → 92 MB on macOS (the hello-world runtime is bigger), 97/104 → 112 MB on Linux.

Nothing regressed functionally. Every check passes on both versions.

## Decision

**GO WITH CONDITIONS:** Bun-compiled single-file binaries are the main distribution, with Node 24 as the supported fallback.

Conditions and minimum versions:

1. **Bun ≥ 1.4.5 for release builds** (it fixes the macOS signature kill, the main blocker). Pin it in CI and in `packageManager`. 1.2.15 is acceptable for development, but its macOS compile output must be re-signed. The `engines.bun` floor of 1.2.15 should be raised for anything that compiles. The lead should decide whether to move the repo floor to 1.4.5.
2. **Node ≥ 24** (already in `engines`). `node:sqlite` and type stripping both rely on it.
3. **Release binaries on macOS must be properly signed and notarized**, not just ad-hoc. Not tested here; see "Not verified".
4. **The Node fallback is source-in-workspace only until a build step exists.** A published `npx factory` package must ship compiled JavaScript, because Node refuses to strip types under `node_modules`.
5. Plan for 60–115 MB per binary. It is mostly the runtime, so adding dependencies is cheap.

Rules for runtime-neutral code:

- **Entry points are the only runtime-specific files.** One per runtime (`main.bun.ts`, `main.ts`). Everything else imports no `Bun.*` and no `bun:*` modules.
- **Every runtime-specific API sits behind an interface with a twin file** (`sqlite.bun.ts` and `sqlite.node.ts`). Callers receive the implementation by injection, never through a conditional `import()` on the runtime.
- **Use only web-standard or `node:*` APIs both runtimes have.** Check against Bun before adding one: `node:sqlite` is not in Bun, so it lives in a twin file only. No `node:test`.
- **HTTP is Hono's `fetch` handler**; only the entry file picks `Bun.serve` or `@hono/node-server`.
- **SQL goes through Kysely**, never a driver directly.
- **Source-export workspace packages stay symlinked.** Relative imports carry `.ts`. Erasable TypeScript only (already enforced).
- **Ajv may compile schemas at runtime** (verified in the binary). Don't use `eval`-style code generation that depends on a specific runtime.
- **Run tests under Vitest on Node and under `bun test`** (already the repo's setup), and exercise the compiled binary in CI (`--selftest`-style smoke test).
- **Don't run Vitest under Bun** (`bun --bun vitest`).

## Consequences

- P0-11 (`factory validate`) and P0-13 (CI) can build on `bun build --compile`. P0-13 should add: a Bun ≥ 1.4.5 pin, cross-compile jobs (they need network for the target runtime), a smoke run of each binary, and native x64 timing. The architecture plan's "Runtime" row stays as written; add the Bun floor and the `node_modules` caveat to §8.
- Each binary is large. Homebrew and curl-installer downloads will be 25–50 MB compressed (not measured). If that matters, revisit after measuring gzip size.
- The `factory-net` Go binary and the TypeScript binary stay separate.

## Not verified

- **Linux x64 performance.** The x64 binary ran only under emulation on an arm64 host, so its start time and RSS are not real.
- **macOS x64 and Windows** binaries (the plan mentions Windows). Not built.
- **Code signing and notarization** with a real Developer ID, and Gatekeeper behavior for a downloaded (quarantined) binary. Only ad-hoc signing was tested.
- **Linux libc variants**: only `debian:bookworm-slim` (glibc) was tried. musl/Alpine (`bun-linux-x64-musl`) and older glibc were not.
- **Compressed download size**, and `bun build --compile --minify` / `--bytecode` effects on size and start time.
- **Long-running behavior**: memory under load, `bun:sqlite` vs `node:sqlite` performance and WAL behavior differences, and Kysely transactions on the custom dialect (only a simple insert/select was tested; no streaming).
- **dockerode against a real container lifecycle** (`createContainer`, exec, attach streams) and ssh2 connections inside the binary. Only `version()` was called.
- **Bun 1.4.5 installed via npm** into a scratch directory, not via the official installer. Binary behavior should match, but the install path was different.
- **Why Bun 1.4.5 binaries are larger** (not investigated).
- The workspace-symlink result assumes Bun's default hoisted linker. `bun install --linker isolated` was not tried.

## Open questions

- ~~Raise the repo's Bun floor to 1.4.5 (`packageManager`, `engines.bun`)?~~ Done on 2026-11-24: `packageManager`, `engines.bun`, CI and the lead's machine are on 1.4.5.
- `bun.lock` was not committed with this branch: adding `spikes/runtime` needs the lead to regenerate it after merge (`@hono/node-server`, `ajv`, `dockerode`, `hono`, `kysely`, `yaml`, `@types/dockerode`).
- Root `tsconfig.json` does not include `spikes/*`, and root Vitest/`bun test` don't run them. `spikes/runtime` has its own `tsconfig.json` (`bunx tsc -p spikes/runtime/tsconfig.json` passes). P0-13 can decide whether the spike's selftest belongs in CI. The best outcome is that the real coordinator takes over the same smoke test.
- Should the Node fallback ship as JavaScript built with a bundler (esbuild/tsdown), or as Node SEA? Not decided here; the first is simpler.
