# ADR-0028: Declarative model routers, Web Config Studio, and Benchmark Pareto UI

- **Status:** accepted
- **Date:** 2026-12-06
- **Task:** Parity tracks (Model Routers, Config Studio, Benchmarks Pareto) · **Author:** Lead (`gemini-4-neon`)
- **Plan sections:** `docs/architecture-plan.md` §§3.3, 5.10, 5.12, 8

## Question

How do we add declarative model routing (`.factory/routers/*.yaml`), an in-browser Web Config Studio (`/config`), and multi-variant Benchmark Suites with Pareto frontier analysis (`/benchmarks`) while preserving config-as-code, deterministic replay, team-policy floors (ADR-0019), model withdrawal (ADR-0027), and offline-first operation?

## Options considered

| Option | For | Against |
| --- | --- | --- |
| **A. Additive `v1beta1` kinds (`ModelRouter`, `BenchmarkSuite`) + pure engine modules + Config Studio & Benchmarks API/UI** | Zero breaking changes to existing `.factory/` repos; offline validation & replay preserved; team policy and model withdrawal enforced on every routed target; works identically in solo, peer, and hosted modes; leaves an explicit `ExternalEvaluator` seam for AgentRail Evaluations. | Adds two config document kinds and two UI routes to maintain. |
| **B. Externalize routing into model-proxy only and keep web UI read-only** | Fewer schema additions. | Routing decisions would not be pinned in `RunConfig`, could not be simulated offline (`factory simulate`), and teams would still lack a turnkey web editor, filter tester, and Pareto benchmark visualizer. |

## Evidence

- Existing schema registry (`packages/contracts/src/schemas.ts`) and type generator (`packages/contracts/scripts/gen.ts`) support additive `v1beta1` document kinds with zero filesystem/network dependency.
- Existing transactional config applier (`packages/config/src/documents.ts`) already supports staged atomic writes + validation + rollback (`applyConfig`).
- Existing replay engine (`packages/evals/src/replay.ts`) already supports deterministic cassette-backed scoring; extending it with a multi-variant matrix runner and Pareto frontier calculator reuses the exact same manifest and digest model.

## Decision

**GO:** Adopt Option A across three coordinated tracks:

1. **Declarative Model Routers (`.factory/routers/<name>.yaml`, `kind: ModelRouter`):**
   - Supports `strategy: "rules"` (ordered CEL predicates over `work`, `stage`, and `diff` signals) and `strategy: "classifier"` (bounded classifier model + discrete rubric labels mapped to concrete targets, failing closed to `default` on timeout, error, or invalid label).
   - Every target specifies a **concrete** `<vendor>/<model>` (`ConcreteModel`, no `*` wildcards) and optional `harness`; router-to-router chains are forbidden by schema and compiler.
   - Stages, agents, and workflow/factory defaults may specify `router: <RouterRef>`. At compile time, every reachable target in a referenced router is checked against `TeamPolicySpec` floors; at dispatch time, withdrawn models automatically fall back through `fallbacks[]` → `default` or fail closed with an explicit refusal.
   - Routing decisions return a deterministic `RouterDecision` (`routerName`, `routerDigest`, `strategy`, `matchedRoute`, `resolvedModel`, `resolvedHarness`, `fallbackUsed`, `reason`) for simulation, explainability, and replay.

2. **Turnkey Web Config Studio (`/config` + `/api/v0/config/*`):**
   - Exposes path-confined read/list, live schema + cross-document + team-policy `dryRun` validation with unified line diff, live intake/webhook/router filter testing (reporting both matched and unmatched rules with reasons — zero silent drops), and RBAC-gated saving.
   - Supports **atomic apply** directly to `.factory/` via `@agentrail/config` (`applyConfig`) in local/hosted workspaces, plus a **"Propose as PR"** save mode (`mode: "pr"`) for Git-backed repositories via an injected forge proposal handler.

3. **Benchmark Suites & Pareto Frontier UI (`.factory/benchmarks/<name>.yaml`, `kind: BenchmarkSuite`, `/benchmarks` + `/api/v0/benchmarks/*`):**
   - Declaratively defines pinned task manifests, 1–6 candidate variants (`harness`, `model` or `router`, `agent`, `profile`), repetitions, deterministic gates, calibrated judge rubrics, and an optional `evaluator` seam for **AgentRail Evaluations** (including future browser / computer-use verification).
   - Computes per-variant quality (pass rate), median/p95 cost (USD), median/p95 latency (ms), repetition confidence intervals, non-dominated Pareto frontiers (`cost_vs_quality`, `latency_vs_quality`), and concrete recommendations (`bestQuality`, `bestValue`, `fastestPassing`).
   - Exposes an interactive SVG Pareto scatter plot, variant delta table, per-case gate drilldown, one-click **"Add to benchmark"** from Run Detail, and **"Open in Config Studio"** promotion for winning variants.

## Consequences

- `schemas/v1beta1/` adds `router.schema.json` and `benchmark-suite.schema.json`, and adds `ConcreteModel`, `RouterRef`, and optional `router` fields to `common.schema.json`, `agent.schema.json`, and `stage.schema.json`.
- `packages/config` maps `ModelRouter → routers` and `BenchmarkSuite → benchmarks`.
- `packages/workflow`, `packages/cli`, `packages/evals`, `packages/server`, `packages/sdk`, and `apps/web` gain router resolution/simulation, config studio routes/UI, and benchmark Pareto engine/routes/UI.

## Not verified

- Live LLM classifier calls against real provider APIs (covered with deterministic fake/recorded classifiers in unit and integration tests).
- Live GitHub/GitLab PR creation from Config Studio `mode: "pr"` against remote forges (covered with injected forge proposal handlers and tests).
- Live AgentRail Evaluations browser/computer-use scoring (deferred to the upcoming AgentRail Evaluations integration; evaluator plug-in interface is verified with synthetic evaluators).

## Open questions

- Whether to add per-workspace Git branch protection discovery in `GET /api/v0/config/tree` so the UI defaults `mode: "pr"` automatically when `main` is branch-protected.
