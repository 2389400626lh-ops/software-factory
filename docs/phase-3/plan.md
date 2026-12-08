# Phase 3: stabilization, peer resilience, and hosted beta

**Status:** Waves 1, 2, and 3 engineering complete on fixtures, fakes, and local Postgres/Docker (2026-11-29); Wave 0 live checks (`P3-L1`–`P3-L5`), OSS/commercial release blockers (§0C), and external pilot/pentest remain owner-gated.
**Prerequisite:** [PR #23](https://github.com/agentrail-co/software-factory/pull/23) (`phase-2/wave-5`, merged), [PR #24](https://github.com/agentrail-co/software-factory/pull/24) (`phase-3/wave-1`, merged), and [PR #25](https://github.com/agentrail-co/software-factory/pull/25) (`phase-3/wave-2`, merged).

This plan is the home for:
1. every unmet exit check, omitted feature, broken seam, release blocker, and technical-debt item found in the post-Phase-2 audit of Phases 0–2;
2. every capability explicitly deferred from Phase 2 to Phase 3 (ADR-0013, ADR-0014, ADR-0017, ADR-0018, ADR-0019, ADR-0020);
3. the hosted multi-tenant beta deliverables from [architecture-plan §9, Phase 3](../architecture-plan.md#phase-3-stabilization-peer-resilience-and-hosted-beta-1012-weeks).

**Guiding rule:** do **not** start multi-tenant hosted engineering (Wave 3) until Wave 0's live checks pass on real services and Wave 1's scaling & boundary debt is paid down. Building multi-tenant Postgres on top of unverified live integrations, a single-row global ledger, in-memory polling server projections, and 5,900-line monoliths will compound every failure mode.

---

## Post-Phase-2 audit summary: what was not properly done

Audited across `main` (`9755514`, PRs #1–#22) and open PR #23 (`phase-2/wave-5`, `3b06d18`) against `docs/architecture-plan.md`, `docs/phase-0/report.md`, `docs/phase-1/plan.md`, `docs/phase-2/plan.md`, ADRs `0001`–`0020`, and the codebase.

| Severity | Finding | Evidence / location | Target wave |
| --- | --- | --- | --- |
| **Blocker** | **Zero live runs across Phases 0–2.** Every harness, GitHub App, tailnet, OAuth/CIMD, Slack, Linear, Sentry, PagerDuty, and Apple signing check ran only on synthetic fixtures/fakes. | `docs/phase-0/report.md`, `docs/phase-1/plan.md`, `docs/phase-2/plan.md`, `CHANGELOG.md` (PR #23) | Wave 0 |
| **Blocker** | **Public/OSS release blockers unresolved.** 40 affectUI Pro source files live in `apps/web/src/components/ui/` (approved inside binaries only); 600+ commits carry personal Gmail; `actions/attest-build-provenance` needs a public repo; `v1beta1` `$id` domain undecided; Electrobun/Hutch shipped binary licenses unconfirmed; `factory` / `.factory/` naming collides with Factory.ai. | `THIRD_PARTY.md`, `scripts/release/github-release.yml`, `docs/decisions/0009-schema-versioning.md`, `docs/decisions/0010-mac-app.md` | Wave 0 |
| **High** | **`factory relay serve` is not wired into the CLI.** `packages/relay/src/index.ts` exports `serveRelay` as a library entry ("Library entry for factory relay serve"), but `packages/cli/src/main.ts` and `args.ts` have no `relay` subcommand. Operators cannot self-host the relay via CLI. | `packages/relay/src/index.ts:11`, `packages/cli/src/main.ts`, `packages/cli/src/args.ts` | Wave 1 |
| **High** | **Mac app (`apps/mac`) breaks in Phase 2 team mode and lacks signing/notarization.** `apps/mac/src/supervisor.ts` and `inbox.ts` only launch solo `factory up` and call unauthenticated loopback HTTP (`/api/v0/inbox`, `/api/v0/events`), which team mode refuses after `factory team init`. ADR-0010 conditions 2, 5, 6 (Developer ID signing, notarization, auto-update, binary licenses, live click & `launchAtLogin`) remain open. | `apps/mac/src/supervisor.ts`, `apps/mac/src/inbox.ts`, `docs/decisions/0010-mac-app.md` | Wave 0 / Wave 1 |
| **High** | **102 cross-package relative (`../../`) imports & 5 undeclared CLI dependencies.** `packages/cli/src/` imports directly into `../../broker/src/`, `../../linear/src/`, `../../mcp-gateway/src/`, `../../relay/src/`, `../../resources/src/` (none declared in `packages/cli/package.json`), and `packages/server/src/context-routes.ts` imports `../../context/src/index.ts`. | `packages/cli/package.json`, `packages/cli/src/*.ts`, `packages/server/src/context-routes.ts` | Wave 1 |
| **High** | **Single-row global ledger projection never split (flagged "before Phase 2").** `packages/ledger/src/projection.ts` still rewrites one global row on every event, so write cost grows with total historical runs; `humanReviewMs` is still never populated in `packages/ledger/src/reduce.ts`. | `packages/ledger/src/projection.ts:4`, `packages/ledger/src/reduce.ts`, `docs/phase-1/plan.md:175` | Wave 1 |
| **High** | **In-memory server projections rebuilt & schema-validated on startup + polling.** `packages/server/src/core-source.ts` pages the entire history into `projection.ts` in memory on every start (calling `validate("Event", event)` per event) and polls via `setInterval` instead of using core projections + append notifications. | `packages/server/src/core-source.ts:81-134`, `packages/server/src/projection.ts` (1,330 lines), `docs/phase-1/plan.md:181` | Wave 1 |
| **High** | **Monolith files violating `AGENTS.md` ("small modules and plain functions").** `decide.ts` (5,927 lines), `dispatch.ts` (4,346 lines), `executor.ts` (2,037 lines), `up-agents.ts` (1,847 lines), `projection.ts` (1,330 lines). Caused 4–7 review/fix rounds per wave in Phase 2. | `packages/workflow/src/{decide,dispatch}.ts`, `packages/agent-stage/src/executor.ts`, `packages/cli/src/up-agents.ts` | Wave 1 |
| **High** | **CLI version mismatch & stale plan docs.** `packages/cli/package.json` is still `0.1.0` while Wave 5 `CHANGELOG.md` drafts `0.2.0`; `packages/factory-mcp/src/server.ts:271` hardcodes `version: "0.0.0"`; `docs/phase-2/plan.md` lines 3–7 on `phase-2/wave-5` still claim Wave 1 / P2-01a is building; `docs/design-partners.md` has an unfilled contact channel. | `packages/cli/package.json:3`, `packages/factory-mcp/src/server.ts:271`, `docs/phase-2/plan.md` (PR #23), `docs/design-partners.md` (PR #23) | Wave 0 / Wave 1 |
| **Medium** | **Dropped Phase 1/2 features with no prior Phase 3 tracking.** GitHub issue/PR comment commands (§8), Gemini CLI harness (§8), TypeScript SDK (§8), Factory MCP missing tools (`ask`, `propose_action`, `resources.request`, `describe/call`, off-host route), `factory gate resolve` (Action-only PR resolution), `factory apply` / `factory pack add` / `factory.lock`, restricted artifacts/context & `artifact.tombstoned` retention (§2.5), first cloud microVM provider (E2B / Vercel Sandbox). | `packages/intake/src/`, `packages/harness/src/mappers/`, `packages/factory-mcp/src/server.ts`, `packages/cli/src/args.ts`, `docs/reviews/p2-r4c-wave-4.md` | Wave 1 / Wave 2 |
| **Medium** | **Unfinished API/contract cleanup & operational edge cases.** `TEAM_API_ROUTES` still split from `API_ROUTES` (258 refs); unused contract exports & reserved schema fields (P2-R3 L5); `ConnectionView.connectedAt` never set; cancelled auto-merge waits 24h (`mergeQueueMs`); hardcoded 50M token cap (no `max_tokens` schema field); local serial `gateway-stack` upstream-audit flake (root cause unknown); stage hard cap > 6h10m outliving unknown-id data-plane tombstone; kept git session forge credential not refreshed across restart; solo 1,024-token registry saturation failing attempts; `apps/web` bundle ~1 MB unsplit; 124 stale local git worktrees (~23 GB). | `packages/contracts/src/api.ts`, `packages/server/src/connection-routes.ts`, `packages/cli/src/up-reviews.ts`, `docs/phase-1/plan.md`, `docs/phase-2/plan.md`, `docs/reviews/p2-r4*.md`, `docs/reviews/p2-r5-wave-5.md` | Wave 1 |
| **Medium** | **Deferred Phase 2 core capabilities explicitly pushed to Phase 3.** Coordinator promotion/handoff/recovery & safe backup restores (ADR-0018 appendix + P2-R0b's 4 design problems); take control/release & on-demand review previews (ADR-0020 §6); HTTPS worker data plane (ADR-0014); encrypted / customer-ingress hosted relay (ADR-0017); filtered read projections for non-maintainer replicas (ADR-0013); directory admin gaps (`update_user`, `reactivate_user`, `set_default_role`, non-owner admin node tokens/`forget`); team policy `dryRun`. | `docs/decisions/0013`–`0020`, `docs/phase-2/plan.md` | Wave 2 / Wave 3 |

---

## Wave 0: Pre-Phase-3 gate — live validation, release hygiene & owner decisions

Nothing in Wave 2+ starts until the live-service assumptions from Phases 0–2 are verified against real providers and the owner settles the open blockers.

### 0A. Merge & housekeeping (immediate)

| ID | Item | Deliverable |
| --- | --- | --- |
| P3-00a | Merge PR #23 (`phase-2/wave-5`) and fix stale `docs/phase-2/plan.md` header | Merge PR #23; update `docs/phase-2/plan.md` lines 3–7 (currently still saying Wave 1 / P2-01a is building) and fill in the contact channel in `docs/design-partners.md` |
| P3-00b | Clean stale worktrees & bump CLI version | Prune the 124 stale local git worktrees (`~/.t3/worktrees/software-factory`); decide version strategy (`0.1.0` vs `0.2.0-rc.1`) so `packages/cli/package.json` and `CHANGELOG.md` agree |

### 0B. Overdue live checks (owner-approved, real credentials)

| ID | Scope | Exact verification required |
| --- | --- | --- |
| P3-L1 | **Phase 0 harnesses (ADR-0001 L1–L6, ADR-0002 C1–C4)** | Real Claude Code & Codex runs in Docker: verify `system/init` tool/skill manifest, `--setting-sources user` + throwaway `HOME` isolation, `claude -p --resume` and `codex exec resume` multi-turn events, interrupt fidelity, usage reporting. Promote ADR-0001 and ADR-0002 from `provisional` to `accepted` (or revise). |
| P3-L2 | **Phase 1 solo vertical slice (1a + 1b)** | Create real GitHub App (`factory github-app create --preset 1b`), run `factory up --verify` and GitHub Action on a throwaway repo, run one full `dev.issue-to-pr` loop on Claude Code and Codex (including SSH VM firewall attestation, real GitHub auto-merge, DCO hook, timeline pagination, authenticated HTTPS fetch). |
| P3-L3 | **Phase 1 dogfooding switch-on** | Review dogfooding models/caps in `.factory/`, install example workflows into `.github/workflows/`, run 2 weeks / 50+ runs in the ledger on this repo (or an agreed dogfood repo). |
| P3-L4 | **Phase 2 multi-machine & integrations (2a–2d)** | Two physical/VM machines on a real tailnet (direct argv/env scan on worker host, hosted Tailscale OAuth enrollment, remote Docker + native Linux Docker + rootless Docker); reinstall Slack app with `channels:history`, `groups:history`, `im:history` and test live card + crash history lookup; live Linear (`actor=app`, confirm `orderBy: createdAt` ordering and ack timing); live Sentry & PagerDuty webhooks + signed outbound webhook to public HTTPS receiver; live mobile web push on iOS/Android over HTTPS; live CIMD/PKCE MCP OAuth server; live OpenCode & Pi checks; live SSH preview (`AllowTcpForwarding yes` + `PermitOpen`); live tailnet preview with Vite `server.allowedHosts`; verify real GitHub/Slack/Linear commit latency against the 2-minute `EffectAmbiguityMs` hold. |
| P3-L5 | **Design-partner pilot (Phase 2 exit)** | Onboard 3–5 teams (3–15 engineers) for 4 weeks using `docs/team-quickstart.md` and `docs/design-partners.md`; gather real spend/estimate accuracy data (ADR-0019) and operational feedback. |

### 0C. Public/OSS release blockers & owner decisions

1. **affectUI Pro source (40 files in `apps/web/src/components/ui/`):** replace with MIT components or isolate outside the public OSS tree before opening the repo.
2. **Schema `$id` domain & `v1beta1` freeze (ADR-0009):** confirm `https://schemas.agentrail.co/factory/v1beta1/` (or alternative), clean unused exports/fields (P2-R3 L5), freeze & tag `v1beta1`.
3. **Product/CLI/config naming:** decide whether `factory` and `.factory/` stay or rename (to avoid Factory.ai collision) before external release.
4. **Git history & provenance:** decide whether to rewrite/squash history to strip personal Gmail before going public; activate `scripts/release/github-release.yml` once repo is public (or Enterprise Cloud) so `actions/attest-build-provenance` works.
5. **Mac app signing & licensing (ADR-0010):** obtain Apple Developer ID, test Developer ID signing, notarization, Gatekeeper on quarantined DMG, auto-update feed, real notification click & `launchAtLogin`, and verify Electrobun/Hutch shipped binary licenses in `THIRD_PARTY.md`.
6. **Hosted/commercial decisions:** Apache-2.0 vs open-core split (multi-tenancy, SSO, relay); first cloud sandbox provider (E2B vs Vercel Sandbox); whether ARR is needed for design partners/hosted (ADR-0003); relay hosting & privacy terms (ADR-0017); live-guidance approval exclusion (ADR-0020) and live model kill-switch (ADR-0019).

---

## Wave 1: Phase 1/2 carry-over fixes, missing wires & architecture paydown

All tasks in Wave 1 are pure engineering work on the existing single-coordinator codebase. They eliminate the structural debt and broken seams discovered in the audit before Wave 2/3 builds on top.

### 1A. Missing wires & broken seams

| ID | Task | Lane | Deliverable |
| --- | --- | --- | --- |
| P3-01 | **`factory relay serve` CLI command** | `packages/cli`, `packages/relay` | Wire `serveRelay` (`packages/relay/src/index.ts`) into `packages/cli/src/main.ts` and `args.ts` (`factory relay serve --port --db --token-env ...`), plus help text, doc test, and cross-process CLI test. |
| P3-02 | **Mac app team mode & Milestone 1c completion** | `apps/mac` | Update `apps/mac/src/{supervisor,inbox}.ts` to detect team mode, authenticate via owner socket / `factory login` session (and support pointing at a remote coordinator or local replica), plus signing/notarization/auto-update pipeline once Developer ID is supplied. |
| P3-03 | **GitHub issue/PR comment commands** (§8) | `packages/intake`, `packages/cli/src/up-intake*.ts` | Implement admitted-requester comment commands on issues and PRs (become live/blocked guidance for an open run, or submit a new work item), with deterministic delivery IDs and redaction. |
| P3-04 | **Factory MCP completion** (§5.8) | `packages/factory-mcp`, `packages/cli/src/up-factory-mcp.ts` | Replace hardcoded `version: "0.0.0"` with CLI version; add missing §5.8 tools (`ask`, `propose_action`, `resources.request` for mid-run text-skill loading, and `describe`/`call` pair); add authenticated off-host route over tailnet/HTTPS (ADR-0014). |
| P3-05 | **Action-only PR resolution & operational fixes** | `packages/verify`, `packages/cli`, `packages/server`, `packages/workflow`, `packages/net`, `go/factory-net` | Add `factory gate resolve` for Action-only PR merge/close ledger updates; populate `ConnectionView.connectedAt`; end merge wait early in `up-reviews.ts` when GitHub cancels auto-merge (instead of waiting 24h `mergeQueueMs`); add `max_tokens` schema limit (replacing hardcoded 50M); fix solo 1,024-token registry saturation retry; allow overlay `{ add, remove }` on approval policies; record named gate-rerun selections and `PlanComment.path`; pass lease cap on data-plane revocations (fixing >6h10m tombstone race); refresh kept git session forge credential after restart; resolve P2-R2c N5/N6/N8, P2-R2b lows (per-event 1 MiB batch drop, pid-namespace preview sweep), Docker Desktop preview image pull hint, Vite `allowedHosts` doc note, private-CA MCP trust anchor, Linear >5m skew handling, `backfill` CLI flag, and root-cause the local serial `gateway-stack` upstream-audit flake. |

### 1B. Workspace boundaries & monolith decomposition

| ID | Task | Lane | Deliverable |
| --- | --- | --- | --- |
| P3-06 | **Eliminate 102 cross-package relative imports & fix `package.json` deps** | `packages/*/package.json`, `packages/*/src`, `scripts/ci` | Declare `@agentrail/broker`, `@agentrail/linear`, `@agentrail/mcp-gateway`, `@agentrail/relay`, `@agentrail/resources` in `packages/cli/package.json` (and `@agentrail/context` in `packages/server/package.json`); replace all 102 `from "../../..."` cross-package imports with proper `@agentrail/*` public exports; add a CI lint rule rejecting cross-package relative imports. |
| P3-07 | **Decompose workflow & CLI monoliths** | `packages/workflow/src`, `packages/agent-stage/src`, `packages/cli/src` | Split `packages/workflow/src/decide.ts` (5,927 lines) by concern (intake/admission, stages/fanout, approvals/waivers, effects/recovery, spawn, live sessions/previews); split `packages/workflow/src/dispatch.ts` (4,346 lines) into claim/handover, renewals/access, reports/push-evidence, previews/sessions; split `packages/agent-stage/src/executor.ts` (2,037 lines) and `packages/cli/src/up-agents.ts` (1,847 lines) into cohesive modules. Zero behaviour changes; all existing suites stay green. |

### 1C. Persistence, projection & API scaling (mandatory before multi-tenant Postgres)

| ID | Task | Lane | Deliverable |
| --- | --- | --- | --- |
| P3-08 | **Split single-row ledger projection & populate `humanReviewMs`** | `packages/ledger`, `packages/core`, `packages/store` | Replace the single global ledger row (`packages/ledger/src/projection.ts`) with per-run / incremental indexed storage so append cost is O(1) per event rather than O(N runs); record review-time signals so `humanReviewMs` is populated for Insights and Phase 4 evals. |
| P3-09 | **Move server read models into core projections & remove polling** | `packages/server`, `packages/core`, `packages/store` | Persist `RunSummary`, `EvidenceCard`, and `InboxItem` as incremental core projections instead of folding + schema-validating the whole history in `core-source.ts` on every startup; add a public paged history read and push/append notification in `packages/core` to eliminate `pollMs` polling; optimize claim-look per-run transaction overhead (Wave 3 R3g L4); benchmark and tune Postgres budget-book backfill and Phase 1 migration at 100k+ events. |
| P3-10 | **Unify `TEAM_API_ROUTES` into `API_ROUTES`, clean contracts & split web bundle** | `packages/contracts`, `packages/server`, `apps/web`, `schemas/v1beta1` | Merge `TEAM_API_ROUTES` into `API_ROUTES` (dropping `TEAM_ROUTES` duplication in `apps/web/src/data/http-client.ts`); resolve P2-R3 L5 unused contract types and mark Phase 4 schema fields explicitly reserved for the `v1beta1` freeze; code-split `apps/web` (~1 MB bundle) by route/screen. |

---

## Wave 2: Peer resilience & deferred Phase 2 capabilities

Everything promised in `docs/architecture-plan.md` for peer/team deployments that was deferred out of Phase 2 (ADRs 0013–0020) or missed in Phase 1/2.

| ID | Task | Reference | Deliverable |
| --- | --- | --- | --- |
| P3-20 | **Coordinator promotion, planned handoff, fenced recovery & `factory backup`** | ADR-0018 appendix, P2-R0b problems 1–4 | Design ADR-0021 solving all four P2-R0b flaws: (1) retiring coordinator serves its log until successor holds final commit; (2) capability fencing across git sidecar, data plane, broker, gateway without old coordinator's cooperation; (3) whole-log hash chain across writers with non-colliding writer IDs (`e<epoch>-<12 hex>`); (4) standby blob readiness & missing-blob holds. Implement `factory coordinator promote` (handoff + `--recover`), `factory coordinator resume/orphans`, and safe `factory backup` / restore. |
| P3-21 | **On-demand review previews & take control / release** | ADR-0020 §6, §8 | Fresh review sandbox from an approved/pending change's head SHA (new review-lease lifecycle) so PMs/reviewers preview during approval; interactive terminal/workspace take-control & release with explicit human pusher attribution in separation of duties; optional database branching hook on runner spec. |
| P3-22 | **HTTPS worker data plane** | ADR-0014, P2-R2c N3/N4 | Serve worker claims, git/model/MCP data-plane relay over mTLS / Ed25519-authenticated HTTPS so remote workers operate behind any NAT without requiring Tailscale/Headscale; enable `factory node token worker` once backed by the data plane. |
| P3-23 | **Restricted artifacts/context, retention & tombstoning** | §2.5, ADR-0013, ADR-0015 | Role-gated restricted artifacts and restricted context records (stored as blobs referenced by hash rather than plaintext in broadcast event payloads); retention policy enforcement emitting `artifact.tombstoned`; filtered read projections for non-maintainer offline replicas. *(Prerequisite for Phase 4 SRE/DevOps packs.)* |
| P3-24 | **Directory admin completeness & policy dry-run** | ADR-0015, ADR-0019 | Add `update_user`, `reactivate_user`, `set_default_role`; add server routes so non-owner admins can mint node tokens and run `node forget`; add `PUT /api/v0/team-policy?dryRun=true` showing which repo workflows would raise or refuse. |
| P3-25 | **Factory packs, `factory apply`, `factory.lock` & TS SDK** | §3.1, §3.3, §8 | Implement `factory pack add` / `factory.lock` digest pinning and `factory apply` atomic config apply; publish typed `@agentrail/sdk` TypeScript client over the REST/SSE API. |
| P3-26 | **Additional harnesses & first cloud microVM provider** | §5.3, §5.4, §8, ADR-0004 | Add **Gemini CLI** and generic **ACP** harness drivers (adapting T3's `effect-acp` if needed); implement the first cloud microVM `SandboxProvider` (**E2B** or **Vercel Sandbox**, per owner decision) passing the sandbox conformance kit; optional `factory up`/`worker` supervision of `factory-net`. |

---

## Wave 3+: Hosted beta (multi-tenancy, hosted pools, SSO, migration, forges)

Builds on Waves 0–2 once single-tenant peer resilience, scaling projections, and live integrations are proven.

| ID | Area | Deliverable |
| --- | --- | --- |
| P3-30 | **Multi-tenant Postgres & RLS** | Tenant-scoped schema + Postgres Row-Level Security across events, commits, projections, ledger, directory, and policy tables; tenant-isolated connection pooling and advisory locking; property tests proving zero cross-tenant leakage. |
| P3-31 | **S3/R2 blobs & per-tenant KMS** | S3/R2 `BlobStore` backend with customer-owned bucket option for transcripts/evidence; per-tenant KMS envelope encryption for broker vault, signing keys, and integration secrets. |
| P3-32 | **Hosted worker pools & BYO compute** | Hosted pools across two cloud sandbox providers (e.g., E2B/Vercel + Modal/Fly); bring-your-own outbound-only customer workers (using Wave 2's HTTPS worker data plane); bring-your-own provider accounts. |
| P3-33 | **SSO, org hierarchy & audit export** | OIDC/SAML SSO mapping into `DirectoryView`; org → team → project hierarchy; tamper-evident audit log export from the hash-chained event log. |
| P3-34 | **Hosted relay & optional hosted ARR** | Fold `packages/relay` into the hosted platform with at-rest encryption or customer-controlled ingress (ADR-0017); hosted ARR decision per ADR-0003 & design-partner feedback. |
| P3-35 | **Migration (`factory export` / `import`)** | Lossless event-log, receipt, and blob export/import moving a team from solo → peer → hosted with chain verification. |
| P3-36 | **More forges (GitLab & Bitbucket)** | Intake adapters, change readers, check-run/status publishers, review bridges, and effectors for GitLab and Bitbucket (adapting T3's `source-control-*` patterns, recorded in `THIRD_PARTY.md`). |
| P3-37 | **Operations, metering & security audit** | Metering and billing (pass-through model costs, zero platform fee on BYO compute); SLOs, status page, incident runbooks; external penetration test. |

---

## Phase 3 exit criteria

1. **Wave 0 complete:** all Phase 0–2 live checks passed on real services; `v1beta1` frozen and tagged; OSS/release blockers resolved; Mac app signed, notarized, and team-mode compatible.
2. **Wave 1 complete:** 0 cross-package relative imports; ledger and server projections incremental on SQLite and Postgres; monoliths split; `factory relay serve`, comment commands, and Factory MCP gaps closed.
3. **Wave 2 complete:** `factory coordinator promote` / handoff / fenced recovery and `factory backup` verified across processes; HTTPS remote workers and restricted artifacts/context working.
4. **Wave 3 complete:** 10 teams running on hosted or hybrid; at least one peer team migrated to hosted with full history via `factory export` / `import`; external penetration test passed.

---

## Rules for Phase 3 tasks

- `AGENTS.md` applies throughout (runtime-neutral TS 7, erasable syntax, `.ts` relative imports inside a package, **no cross-package `../../` imports**, dual Node 24 Vitest + Bun test runs, DCO sign-off `git commit -s`, Docker names `sf-p3-<task>-*`).
- **Vendor split (confirmed by owner 2026-11-29):** OpenAI models (`gpt-6.2-sol`, `gpt-6.2-astra`) implement all code and fixes; lead manages/coordinates/integrates; Claude (`claude-fable-5-2`, `claude-sonnet-5-5`) performs cross-vendor reviews.
- Every Wave 2+ design change gets an ADR starting at `0021` (`docs/decisions/0000-template.md`), reviewed cross-vendor before implementation briefs go out.

---

## Integration notes (lead)

### Wave 1 (integrated on `phase-3/wave-1`, 2026-11-29)

All 13 Wave 1 build tasks (`P3-01`, `P3-02`, `P3-03`, `P3-04`, `P3-05a/b/c`, `P3-06`, `P3-07a/b`, `P3-08`, `P3-09`, `P3-10a/b`) and both cross-vendor review fix tasks (`P3-F1`, `P3-F2`) were written by OpenAI (`gpt-6.2-sol` and `gpt-6.2-astra`) and reviewed cross-vendor by Claude Fable 5.2 ([docs/reviews/p3-r1-wave-1.md](../reviews/p3-r1-wave-1.md)).

- **Workspace & structural hygiene:** 102 cross-package relative `src/` imports eliminated, 22 `workspace:*` deps declared, acyclic across all 38 workspaces, `scripts/ci/workspace-imports-check.ts` enforced in `bun run check` and CI (`P3-06`). Monoliths decomposed: `decide.ts` 5,927 → 35 lines (26 modules), `dispatch.ts` 4,368 → 16 lines (20 modules), `executor.ts` 2,139 → 311 lines (10 modules), `up-agents.ts` 1,861 → 711 lines (5 modules) (`P3-07a`, `P3-07b`, `P3-05a`). Web bundle entry cut 1,372 kB → 332 kB (54% less initial live Inbox JS) (`P3-10b`).
- **Missing wires & fixes delivered:** `factory relay serve` CLI with `--token-env`, `0600` SQLite DB, and wildcard-host guard (`P3-01`, `P3-F1`); Mac app solo/coordinator/replica/remote modes with owner-socket & login-code auth (`P3-02`, `P3-F1`); GitHub issue/PR comment commands webhook + polling + CLI wiring (`P3-03`, `P3-05a`, `P3-F2`); Factory MCP `ask`, `propose_action` (requiring `context.record`), `resources.request` (`requires_new_stage` for MCP), `tools.describe`/`call`, version `0.2.0`, `allowedOrigins` (`P3-04`, `P3-10a`, `P3-F1`); `factory gate resolve` SQLite + JSONL (`P3-05a`, `P3-F2`); `go/factory-net` `maxExpiresAt` revocation cap, lock-free revocation persistence, Go + TS WhoIs-before-body checks (`P3-05b`, `P3-05a`); persisted broker `connectedAt`, approval overlay `{ add, remove }`, `limits.max_tokens`, 1,024-entry git-credential registry `retryAfterMs`, cancelled auto-merge early fail, `PlanComment.path`, `API_ROUTES` unification (`P3-05c`, `P3-10a`, `P3-F1`, `P3-F2`).
- **Scaling projections delivered:** `ledgerStreamProjection` + `createIncrementalLedger()` + `time.humanReviewMs` (`P3-08`); core `historyPage`/`subscribe`/`checkpoint`/`saveCheckpoint` + compact incremental server read-model checkpoints (`P3-09`, `P3-F1`).
- **Carried transparently from Wave 1 into Wave 2:** off-host MCP listener wiring (`M3`, paired with `P3-22`), CLI one-shot per-stream ledger reader migration (`M5`), standalone Action JSONL verified-SHA export field (`M6` residual), test-file relative import cleanup (`M9`), and remaining Wave 1 secondary lows (`M7`: private-CA MCP trust anchor, Linear >5m skew, per-event 1 MiB batch drop, pid-namespace preview sweep, `backfill` CLI flag, local serial `gateway-stack` audit flake, per-stage `limits.max_tokens` override).

### Wave 2 (integrated on `phase-3/wave-2`, 2026-11-29)

Three design ADRs ([ADR-0021](../decisions/0021-coordinator-promotion-recovery-backup.md), [ADR-0022](../decisions/0022-review-previews-take-control-https-workers.md), [ADR-0023](../decisions/0023-restricted-artifacts-retention-filtered-replicas.md)) were drafted by OpenAI (`gpt-6.2-astra`), reviewed cross-vendor by Claude Fable 5.2 ([P3-R2a](../reviews/p3-r2a-design.md)), revised, and accepted before implementation. All 8 Wave 2 feature lanes (`P3-20`, `P3-21`, `P3-22`, `P3-23`, `P3-24`, `P3-25`, `P3-26a/b`), integration wiring (`P3-27`), and review fixes (`P3-F4`, `P3-F5`, `P3-28`) were implemented by OpenAI (`gpt-6.2-astra` / `gpt-6.2-sol`) and reviewed cross-vendor by Claude Fable 5.2 ([P3-R2](../reviews/p3-r2-wave-2.md)).

- **Coordinator promotion, recovery & backup (`P3-20`, `P3-27`, `P3-F4`):** Multi-writer whole-log hash chain with minted writer IDs (`e<epoch>-<12 hex>`), planned handoff draining active leases + retired read-only sync routes (surviving restart even after inventory lists successor), operator-fenced recovery with CLI `pending`/`reconcile`/`repair-blobs`/`resume`, cross-store orphan tombstone export/import (`--export`/`--import` + `--confirm-orphans-checked`), `AcceptedHead` rebuild on promotion, standby blob readiness & missing-blob holds, and verified SQLite/Postgres `factory backup` & `restore`.
- **Review previews, interactive control & contributor independence (`P3-21`, `P3-27`):** Exact-head read-only review previews with `RunnerPreview.db_branch.hook` durable cleanup, fenced interactive control console with credential lane suspension during hold (`M4`), restricted control audit transcripts (`M6`), and always-on human `contributor` exclusion across all approval paths + earned-autonomy disable (`M5`). *(Note: production worker `ReviewRuntime`/`ControlRuntime` providers remain dormant / fail-closed `unsupported` until configured with a qualified sandbox provider.)*
- **HTTPS worker data plane & off-host Factory MCP (`P3-22`, `P3-27`):** Cross-runtime Node 24 / Bun 1.4.5 / Go TLS 1.3 exporter (`EXPORTER-agentrail-relay-v1`) + Ed25519 streaming admission (binding both `Authorization` and `x-api-key`), streaming git/model/MCP relay with mid-stream revoke cancellation, `factory node token worker` gated on data-plane readiness, and off-host Factory MCP (`publicOrigin`, `allowedOrigins`, `extraTools`, `sessionResponseFor`, peer binding, host-side signing adapter, closing Wave 1 `M3`).
- **Restricted artifacts/context, retention & filtered replicas (`P3-23`, `P3-27`, `P3-F5`):** Blob-backed `@2` restricted context/artifacts, uniform 404 restricted blob disclosure (`L1`), `read_restricted` live agent sessions (`M2`), per-reference `artifact.tombstoned@2` with incremental blob-reference ledger (`M4`), closed `filtered/v1` offline replicas with lossy-recovery stream rotation (`M3`) & `store-kind` guard (`L2`), and CLI `findings`/`ledger` per-stream reads (closing Wave 1 `M5`).
- **Directory admin, policy dry-run, packs, SDK & harnesses (`P3-24`, `P3-25`, `P3-26a/b`, `P3-27`, `P3-F5`):** `update_user`, `reactivate_user`, `set_default_role` (viewer-only), non-owner admin HTTP node token & forget routes, `PUT /api/v0/team-policy?dryRun=true` (+ `x-factory-dry-run: 1`), `factory pack add/verify/list` + `factory.lock` (HTTPS-only remote packs, `L4`), `factory apply`, `@agentrail/sdk` typed HTTP/SSE client, Gemini CLI + generic ACP harness drivers, E2B cloud microVM `SandboxProvider`, PID-namespace preview sweep, Action JSONL `verifiedHeadSha`, Linear server-cursor skew handling, MCP private-CA Docker mount (`M7`), per-stage `max_tokens`, and `factory up --backfill`.

### Wave 3 (integrated on `phase-3/wave-3`, 2026-11-29)

The hosted beta architecture ADR ([ADR-0024](../decisions/0024-hosted-beta-architecture.md)) was drafted by OpenAI (`gpt-6.2-astra`), reviewed cross-vendor by Claude Fable 5.2 ([P3-R3a](../reviews/p3-r3a-design.md)), revised and accepted (`P3-D24r`, `gpt-6.2-sol`) before coding. All 8 Wave 3 feature tracks (`P3-30`–`P3-37`), integration wiring (`P3-38`), and review fix passes (`P3-F7`, `P3-F8`, `P3-F9`) were implemented by OpenAI (`gpt-6.2-astra` / `gpt-6.2-sol`) and reviewed cross-vendor by Claude Fable 5.2 ([P3-R3](../reviews/p3-r3-wave-3.md)).

- **Multi-tenant Postgres & RLS (`P3-30`, `P3-38`, `P3-F7`):** Hosted v4 schema with `ENABLE`/`FORCE ROW LEVEL SECURITY` across events, commits, projections, ledger, directory, policy, metering (`meter_rows`, `meter_billing_outbox`), and tenant-wide placement (`tenant_placements`) tables; `TenantScopedStore` (`READ COMMITTED` + `SET LOCAL` + per-team advisory lock first); `PreScopeLookup` (`sf_lookup` role + `SECURITY DEFINER` `sf_routing.resolve`); boot-time `verifyRlsCatalog` with scope-column default checks; Postgres `queueInventory()` for migration parity; live Postgres 14.17 non-superuser RLS isolation tests.
- **Object storage & KMS custody (`P3-31`):** New `@agentrail/blobs` S3/R2 SigV4 `HostedBlobStore` (tenant/team prefixing, SSRF allowlist + private-IP denial, STS `ExternalId` + `x-amz-expected-bucket-owner`, SHA-256 verification on put/get, versioned deletion, no presigned URLs), `KmsProvider` (local AES-256-GCM, AWS KMS, GCP KMS, revision+team AAD binding), and KMS-backed broker vault CAS rewrap.
- **Hosted worker pools & BYO compute (`P3-32`, `P3-F8`):** `VercelSandboxProvider` passing the sandbox conformance suite, multi-provider hosted pool router with tenant/team quota reservations, bounded settle-window ambiguous-create reconciliation surfacing unowned labelled resources, scope-bound reaper, BYO worker/account placement origins (`hosted`/`byo_worker`/`byo_account`), and bounded-retention tenant-scoped placement storage.
- **SSO, org hierarchy & tamper-evident audit export (`P3-33`, `P3-38`, `P3-F8`):** OIDC PKCE/JWKS (`hd`/`tid` pinning, SSRF-safe outbound transport, 60s issue skew) + SAML 2.0 (SP-initiated only, XSW-safe single-DOM verification, comment/DOCTYPE rejection), browser-bound rate-limited SSO transactions with oldest-first eviction, expiring JIT viewer freshness, dual-proof linking & admin merges, delta-encoded `OrgHierarchy` journal decoupled from freshness refreshes, `v1beta1` schema + generated contracts for 4 identity variants & 6 hosted directory events, authenticated `/api/v0/org` & `/api/v0/audit/export` routes, lazy `/org/audit` web screen, and hosted HTTP self-approval + 15m grant staleness enforcement.
- **Hosted relay & optional hosted ARR (`P3-34`):** Per-endpoint KMS DEK rotation (age + count caps), RFC 9180 HPKE (`@hpke/core`) customer-controlled ingress, token-auth/GitLab relay refusal, sequence-based `deliveryId`, and opt-in hosted ARR (disabled by default, SHA-256 pinned, private-catalog isolation).
- **Lossless migration (`P3-35`, `P3-38`, `P3-F9`):** `factory export` and `factory import` CLI commands with planned-handoff retire + Ed25519 public-key fingerprint commitment (`install:sha256(spki)`), durable source fence on `--allow-offline-recovery`, full canonical chain/blob/six-inventory parity verification, retention sweep before opening reads, staging DB preservation on late publish errors, generation-scoped imported-blob billing markers, and `resolveDefaultStorePath` (`replica.sqlite` fallback closing Wave 2 `L5`).
- **GitLab & Bitbucket Cloud forges (`P3-36`, `P3-F7`):** New `@agentrail/forges` + intake/effector adapters with SSRF-safe default outbound transport, constant-time GitLab token & Bitbucket raw-body HMAC verification, body-digest webhook dedupe, Bitbucket 12-char abbreviated SHA resolution + canonical brace-stripped UUID identities + terminal-status protection + fail-closed queue check, GitLab FF target-branch landing verification + `squash_option === "never"` precondition, and ADR-0018 lost-reply recovery.
- **Metering, SLOs, status & runbooks (`P3-37`, `P3-38`, `P3-F7`, `P3-F8`):** Fixed-point `MeterRow` with structural + Postgres CHECK zero-fee BYO compute and zero-billed BYO model keys / customer buckets, `importedRow` billing guard, scoped billing sink outbox with late-retry receipt lookup, capped credit allocation, BYO-excluded provider reconciliation, cached public `/status` + operator `/api/v0/operator/status` + rolling 30-day SLOs, and operational runbooks under `docs/runbooks/`.
- **Remaining owner-gated items before public/hosted launch:** Wave 0 live checks (`P3-L1`–`P3-L5`), §0C OSS/commercial blockers (affectUI Pro replacement, `$id` domain freeze, naming, Apple Developer ID), live provider API verification (Vercel Sandbox, GitLab FF capture, Bitbucket Cloud, real S3/R2/KMS), external penetration test, and the minor pre-GA follow-ups noted in `docs/reviews/p3-r3-wave-3.md` (`M3` intake/device/MCP wiring, `M11` `factory up` public-key startup recognition, `L12`/`L13`).
