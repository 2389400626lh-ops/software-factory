# Phase 0 report: contracts, core skeleton and spikes

**Date:** 2026-11-24 · **Owner:** the lead agent (Claude Opus 5.5) · **Task board:** [plan.md](plan.md)

Phase 0 set out to produce the contracts everything else builds on, a core engine skeleton, and one go/no-go decision for each open technical question. All of that is built, reviewed and merged on `main`. The exit check below was run by the lead, not self-reported by the agents.

## Exit criteria

| # | Criterion | Status |
|---|---|---|
| 1 | v1beta1 JSON Schemas with valid and invalid examples, frozen | **Built, not yet frozen.** 16 schemas, a 49-type event catalog, 27 examples, 59 invalid fixtures. The freeze waits on one answer: the `$id` domain (see "Needs you") |
| 2 | Core engine on SQLite and Postgres, under Bun and Node 24, with property tests | **Met.** One transaction for events, projections, receipts, outbox and timers; fenced leases; HLC; peer ingest; paged replay. Property tests compare SQLite with Postgres; crash tests kill the process at several points, including after writes but before commit |
| 3 | `factory validate` offline, as a compiled binary | **Met.** The compiled binary accepts all 27 examples and rejects 59 of 59 invalid fixtures with the expected pointer and keyword |
| 4 | ADRs ending in go/no-go | **Met.** 9 of 9 (see "Decisions") |
| 5 | Harness driver chosen | **Met, provisionally.** The thin exec driver, pending six live checks at the start of Phase 1 (Phase 0 made no live agent runs, by your decision) |
| 6 | End-to-end check run by the lead | **Met.** All 15 steps pass (see below) |

## Exit check

`bun run phase0:e2e` ([scripts/phase0-e2e.ts](../../scripts/phase0-e2e.ts)) runs the plan's seven items in one command.

Run by the lead on 2026-11-24 at commit `9c9dd78` (macOS arm64, Docker 29.9.3, Bun 1.2.15, Node 24.22.3). **All 15 steps passed**, and nothing was left running.

| Item | Step | Result |
|---|---|---|
| 1–4 | `bun run ci` with a real Postgres: lint, typecheck, Vitest on Node 24, `bun test`, the affectUI notice check, store tests on Postgres, the compiled `factory` binary on every example and every invalid fixture, Go tests, web build, license check, secret scan, workflow lint | pass (107 s) |
| 5 | Replay equality: seeded random command streams, SQLite vs Postgres vs replay | pass |
| 4 | `factory validate examples` from source: 0 errors, 0 warnings in 27 files | pass |
| 6 | P0-09 runtime: compiled binaries for three targets, plus Node 24 | pass |
| 6 | P0-10 CEL: conformance across ten candidates | pass |
| 6 | P0-03 harness driver: 20/20 fixture replays through real processes | pass |
| 6 | P0-03 live checks: report "skipped" (no live agent runs in Phase 0) | pass (skipped, as required) |
| 6 | P0-04 harness isolation: dry run of 15 scenarios | pass |
| 6 | P0-06/P0-17 sandboxes: Docker and SSH conformance, with both harness drivers running inside | pass (97 s) |
| 6 | P0-07 factory-net: tailnet demo, 9 checks | pass |
| 6 | P0-08/P0-20 gateway and broker: end-to-end tests and 35 of 35 mutations caught | pass (156 s) |
| 6 | P0-05 ARR: self-host, strict pulls, tamper refusal | pass (104 s) |
| 7 | ADRs: 9 of 9 end in a go/no-go and list what they could not verify | pass |

A trial run an hour earlier failed once, on a sandbox timeout reported as an ordinary exit under load. That was a real race, fixed in `682d26b` before this run.

## What exists now

| Area | Where | What it does |
|---|---|---|
| Contracts | `schemas/v1beta1`, `packages/contracts` | JSON Schemas, generated TS types, `validate(kind, doc)`; the event envelope |
| Core engine | `packages/core`, `packages/store` | Durable event log, reducers, outbox, timers, fenced leases, peer ingest, replay; Kysely over SQLite (Bun and Node twins) and Postgres |
| Run state machine | `packages/runs` *(retired in Phase 1; replaced by [`packages/workflow`](../../packages/workflow/))* | The §2.4 lifecycle as pure code: artifact-bound approvals, waivers, retry caps, fanout, loops; its diagram was generated from the transition table |
| Policy | `packages/cel`, `go/cel-wasm` | cel-go compiled to Wasm behind a typed, bounded TS API; per-site environments built from the schemas |
| CLI | `packages/cli` | `factory validate`: schemas, references, `extends:` chains, CEL type checks, with file:line:col errors; compiles to one binary |
| Sandboxes | `packages/sandbox` | `SandboxProvider` contract, a conformance kit for contributors, local/Docker/SSH adapters, stdin and signal delivery |
| Harness drivers | `packages/harness` | `HarnessDriver` contract, Claude Code and Codex mappers, a fake harness, a conformance kit; runs inside sandboxes |
| Model-key proxy | `packages/model-proxy` | Per-run tokens swapped for the real key outside the box; model allow-list; budget charged at the worst case when usage is missing |
| Tool boundary | `packages/broker`, `spikes/gateway` | agentgateway with CEL tool filtering in front of MCP servers; our RFC 8693 broker; revocation with a stated bound |
| Networking | `go/factory-net`, `packages/net` | Opt-in tailnet (tsnet + Headscale): caller identity and roles via WhoIs, ACLs |
| Web UI | `apps/web` | Clickable prototype on fixture data, built on affectUI: inbox, decision view, run detail, live fanout, runs board, insights |
| CI | `.github/workflows/ci.yml`, `scripts/ci` | 14 jobs, pinned by SHA, secret scan, license check; `bun run ci` reproduces it locally |

## Decisions

| ADR | Question | Decision |
|---|---|---|
| [0001](../decisions/0001-harness-driver.md) | Harness driver | **Go with conditions (provisional):** a thin exec driver for Claude Code and Codex. Rivet is deferred until we need a third harness or HTTP control of remote boxes. Condition: live checks L1–L6 pass at the start of Phase 1 |
| [0002](../decisions/0002-harness-isolation.md) | Harness isolation and model keys | **Go with conditions (provisional):** no single flag isolates Claude Code; it takes a run-owned config dir, strict MCP config and a throwaway HOME together. Model keys reach a run only through the proxy. Condition: live checks C1–C4 |
| [0003](../decisions/0003-arr.md) | ARR | **Optional self-hosted backend: go with conditions. Default or hosted: no-go.** The git catalog stays the default; ARR needs reinstalling of pinned older versions to work first |
| [0004](../decisions/0004-sandboxes.md) | Sandboxes | **Go:** our own contract and adapter kit. A ComputeSDK bridge may come later, gated on conformance per provider |
| [0005](../decisions/0005-networking.md) | Networking | **Go with conditions:** `factory-net` with tsnet; plain HTTP inside the tailnet (WireGuard already encrypts and authenticates). Needs Go 1.27.4 |
| [0006](../decisions/0006-gateway-broker.md) | MCP gateway and broker | **Go with conditions:** open-source agentgateway plus our own broker (token minting is enterprise-only in agentgateway). Revocation is immediate where the upstream validates online, otherwise bounded by a capped token lifetime |
| [0007](../decisions/0007-runtime.md) | Runtime | **Go with conditions:** Bun-compiled binaries, Node 24 as the fallback. Release builds need Bun ≥ 1.4.5 (1.2.15 produces macOS binaries that are killed on launch) |
| [0008](../decisions/0008-cel.md) | CEL | **Go with conditions:** cel-go in Wasm (96.6% of the official conformance cases; the best JS library managed 66.9% and has no type checker) |
| [0009](../decisions/0009-schema-versioning.md) | Schema versioning | **Go:** `apiVersion: factory/v1beta1`; additive changes only until v1 |

## Reviews

Each security- or correctness-critical piece was reviewed by a model from the *other* vendor, and every finding came with a test that proved it.

| Review | Reviewer | Findings | Outcome |
|---|---|---|---|
| [Core engine and run state machine](../reviews/p0-14a-core.md) | Claude Fable 5.2 (code by GPT-6.2 Astra) | 2 high, 7 medium, 4 low, 2 on test strength | All fixed in P0-18; 26 proof tests pass |
| [Gateway, broker and model proxy](../reviews/p0-14b-gateway.md) | GPT-6.2 Astra (code by Claude Fable 5.2 and Sonnet 5.5) | 4 high, 8 medium, 1 low | All fixed in P0-20; mutation check grew from 18 to 35 controls, all caught |

The most important catches: the coordinator could not act on a run once a worker had leased it; an applied change could end "expired" with no rollback; every event rewrote every run (69 ms per event at 6,000 runs); a second gateway listener accepted run tokens; model output without usage was charged as zero.

## Integration problems the lead fixed

Merging found problems no single branch showed:
- Bun's global types narrowed the `Request` constructor once a Bun-specific module joined the program (two files).
- A developer's global gitignore silently dropped a canary file from an agent branch.
- CI and the core tests used different names for the Postgres URL; the CI hook pointed at the wrong package.
- Root test globs pulled in a spike whose tests need their own Docker stack, and the run hung.
- The local secret scan read unmerged task branches; one false positive (a fake session id) is now ignored by fingerprint, with its reason.
- A timeout race in sandbox exec, seen once under load in the exit-check trial.
- `factory validate` against the real contracts needed per-workflow CEL scopes and better schema messages (P0-19).

## Changes to the architecture plan

Recorded in the plan as Revision 3:
- CEL is strict: no mixing of int and double (`1.0 + params.min_effect`), `loop` is reserved (loop stages are read by their stage id), and string comparison is alphabetical (name the levels: `in ['medium', 'high']`).
- `work.risk` is `work.riskTier`; artifacts that expressions read declare a `schema`.
- §5.4: the thin exec driver for Phase 1; the isolation recipe.
- §5.6: the broker is ours; revocation bound; `run.start` carries scopes per upstream.
- §5.7: ARR optional, git catalog default.
- §5.9: plain HTTP inside the tailnet; Headscale caveats.
- §5.11: Bun ≥ 1.4.5 for releases; Vitest on Node plus `bun test`; cel-go in Wasm; Go 1.27.4; affectUI.

## How the models did

Every task's output was reviewed, rerun and merged by the lead. "Rework" counts what had to happen after the agent reported done.

| Task | Model | Result | Rework |
|---|---|---|---|
| P0-01 Schemas | Claude Fable 5.2 | Complete and careful | Integration with CEL and the CLI needed P0-19 |
| P0-02 Core engine | GPT-6.2 Astra | Complete; strong crash tests | 15 review findings, fixed by the same model (P0-18) |
| P0-03 Harness driver | Claude Opus 5.5 | Complete | The sandbox seam needed P0-17 |
| P0-04 Harness isolation | Claude Sonnet 5.5 | Complete | A gitignored file; one type fix |
| P0-05 ARR | GPT-6.2 Sol | Complete; cut off by a machine restart during its final rerun | Lead reran it |
| P0-06 Sandboxes | GPT-6.2 Sol | Complete | Seam extended in P0-17 |
| P0-07 factory-net | Claude Opus 5.5 | Complete, clean | None |
| P0-08 Gateway and broker | Claude Fable 5.2 | Complete; mutation-tested | 13 review findings, fixed by the same model (P0-20) |
| P0-09 Runtime | Claude Sonnet 5.5 (medium) | Complete, clean | None |
| P0-10 CEL | GPT-6.1 Terra, then GPT-6.2 Sol | **Terra stopped after preliminary research.** Sol delivered everything on the retry | One retry |
| P0-11 `factory validate` | Claude Sonnet 5.5 | Complete behind seams | Wired to real contracts in P0-19 |
| P0-12 Run state machine | GPT-6.2 Astra | Complete | Review findings fixed in P0-18 |
| P0-13 CI | Claude Haiku 5.5 | Complete | Env-var name and hook path fixed by the lead |
| P0-14a/b Reviews | Fable 5.2 / Astra | Every finding proven by a test | None |
| P0-16b UI prototype | Claude Opus 5.5 | Complete; matched the agreed direction | None |
| P0-17 Harness in sandboxes | GPT-6.2 Sol | Complete | None |
| P0-18 / P0-20 Fixes | Astra / Fable | All findings fixed, none disputed | None |
| P0-19 Validate on real contracts | Claude Opus 5.5 | Complete | None |

Takeaways: cross-vendor review paid for itself (28 real findings, 6 of them high). Terra was not strong enough for an open-ended evaluation. Haiku was fine for configuration work, with small integration slips.

## What Phase 1 inherits

**Live checks first.** Phase 0 made no live agent runs. One short session at the start of Phase 1 runs ADR-0001's L1–L6 and ADR-0002's C1–C4 against real Claude Code and Codex, with keys through the secure prompt.

**Follow-ups** (also in [plan.md](plan.md), "Integration notes"):
- The UI carries an approval across a rebase on a matching patch-id alone; the server also requires a clean rebase. Align the UI.
- The SQLite adapter is chosen by a runtime check inside the store; ADR-0007 says the entry point injects it.
- Map P0-12's run events onto P0-01's named event catalog, and switch the UI to the generated read-model types.
- The CEL engine cannot declare `dyn`, so open schema fields can't be read in expressions yet.
- The coordinator must send `run.start` with required scopes and repeat `run.end` while revocations are pending.
- CI doesn't yet run the Docker/SSH sandbox suite or the gateway stack.

## Needs you

1. **The schema `$id` domain.** The schemas use `https://schemas.agentrail.dev/factory/v1beta1/`. Confirm the domain, or name another, so v1beta1 can be frozen and tagged. *Open: the owner is deciding.*

Settled on 2026-11-24:

2. ~~Bun upgrade.~~ This machine, `packageManager`, `engines.bun` and CI are on Bun 1.4.5.
3. ~~Branch protection.~~ `main` requires the `CI passed` check from GitHub Actions. Admins can still push directly in an emergency.
4. ~~MPL-2.0 for `lightningcss`.~~ Accepted.
5. ~~License and contributor terms.~~ Apache License 2.0 ([LICENSE](../../LICENSE), [NOTICE](../../NOTICE)), with DCO sign-offs checked on every pull request ([CONTRIBUTING.md](../../CONTRIBUTING.md)). The affectUI Pro files keep affectUI's license, and NOTICE says so.
