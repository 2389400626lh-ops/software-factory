# Phase 1: solo factory, release 0.1

**Status:** Wave 1 merged (2026-11-25). Wave 2 running.

The goal, scope and exit criteria are in [architecture-plan §9](../architecture-plan.md#phase-1-solo-factory-release-01-8-weeks). This file is the task board. The lead (Opus 5.5) owns it: writes the shared contracts, briefs every task, reviews and merges each branch through a pull request, and runs the end-to-end checks.

## Kickoff decisions

- **v1beta1 stays unfrozen.** The schema `$id` domain is still the owner's open question. Phase 1 may change v1beta1 schemas; record each change in `schemas/v1beta1/CHANGELOG.md`. No `v1beta1` tag until the owner confirms the domain.
- **GitHub App setup moves into 1a.** The plan puts the manifest flow in `factory init` (1b), but GitHub only lets an App create check runs, and the evidence card is a check run. So 1a builds the manifest flow as a library (P1-11), and `factory init` reuses it in 1b.
- **No microVM provider in Phase 1.** The owner decided cloud and microVM adapters come later from contributors. Phase 1 ships Docker and SSH; the adapter kit from P0-17 stays the way in.
- **Live runs need the owner.** Tasks use fakes and recorded fixtures only (AGENTS.md rule 6). The live checks (ADR-0001 L1–L6, ADR-0002 C1–C4) and the first real PR verification are lead steps that need the owner's go-ahead and credentials.
- **No desktop app.** The architecture plan has none (it avoids T3's Electron shell, §7.2). The UI is the web app that `factory up` serves on localhost. A desktop shell would be a new decision for the owner.

## Milestones and when you can test

| Checkpoint | What you can test | Still a stub |
|---|---|---|
| **Now** | The web prototype on fixture data (`bun run --cwd apps/web dev`): every screen, all fake | Everything behind the screens |
| **1a, Wave 1 done** | `factory up` starts a local server and serves the web app from it; runs, run detail, gates and live updates come over the real API from a seeded event log | Real PRs; Insights; approvals |
| **1a done ("Verify")** | Label a PR (from any agent or a person) on a test repo. Gates run in a Docker verifier, the evidence card appears as a GitHub check, and the web app shows the run, its Gates and Timeline tabs, and Insights v0. The same gates run as a GitHub Action (`factory gate run --pr N`) | Inbox decisions, Approvals, Decision, Sandbox and Trace tabs, New work item, Workflows, agent runs |
| **1b checkpoint ("first loop")** | Label an issue. Claude Code works on it in a Docker sandbox, gates run, you approve in the web app, and the bot opens the PR | Codex, SSH sandboxes, GitHub-review approvals, merge, budgets |
| **1b done = release 0.1** | The whole `dev.issue-to-pr` workflow, end to end: intake, both harnesses, Docker and SSH, approvals in the web app or through GitHub review, merge through the git proxy, budgets, Insights. The red-team issue fails safely | Phase 2 items (team, Slack, broker in front of MCP) |

## Shared contracts (owned by the lead)

Task agents code against these and don't edit them. Ask in your report if you need a change.

- [`packages/gates/src/contract.ts`](../../packages/gates/src/contract.ts): `Change`, `ChangeReader`, `EvidenceSink`, `VerifierWorkspace`/`VerifierProvider`, `ResolvedGate`, `GateContext`, `GateOutcome`, `GateTier` and `GateEvaluator`. Every gate implementation is a `GateEvaluator`.
- [`packages/contracts/src/api.ts`](../../packages/contracts/src/api.ts): HTTP API v0 between `factory up` and the web app (routes, response types, Host/Origin rules, SSE resume).
- [`packages/verify/src/contract.ts`](../../packages/verify/src/contract.ts) (Wave 2): `VerifyPullRequest`, the one verify-a-PR function every caller shares, and the identity rules for its ids.
- [`packages/contracts/src/envelope.ts`](../../packages/contracts/src/envelope.ts) and the v1beta1 schemas, as in Phase 0. Gate results are the existing `gate.*` catalog events; the evidence card is `evidence-card.schema.json`.

## Roster

Models are chosen per task, as in Phase 0. Every task runs in its own worktree, branches from the wave's base commit, and is merged by the lead through a pull request with signed-off commits.

### Wave 0 (lead)

| ID | Task | Deliverable |
|---|---|---|
| P1-00 | Board, shared contracts, AGENTS.md for Phase 1 | This file; `packages/gates` skeleton with `contract.ts`; `packages/contracts/src/api.ts` |

### Wave 1: Milestone 1a building blocks (parallel)

| ID | Task | Lane | Model | Deliverable |
|---|---|---|---|---|
| P1-01 | Gate engine and static built-ins | `packages/gates` (not `contract.ts`) | Fable 5.2 | `runGatePass`: tier order, parallel tiers, stop at first mandatory failure, enforcement levels, error retry, timeouts, cache, fingerprints, agent feedback, `gate.*` events, evidence-card rows. Built-ins: `protected_paths`, `diff_limits`, `dedupe`, `changed_files_match_intent`, `policy` (CEL) |
| P1-02 | Verifier sandbox and execution gates | `packages/verifier` | GPT-6.2 Sol | `VerifierProvider` for Docker (and local, marked weaker): clean base and head checkouts fetched outside the box. Evaluators: `command`, `fail_to_pass`, `secret_scan`. JUnit parsing, flaky rerun |
| P1-03 | GitHub client, check runs and GitHub gates | `packages/github` | GPT-6.2 Astra | REST client (App JWT, installation tokens, pagination, rate limits), PR to `Change`, `ChangeReader`, evidence card as a check run with annotations, `required_checks` and `external_check` evaluators, webhook signatures, an in-process fake GitHub |
| P1-04 | Run ledger and Insights v0 | `packages/ledger`, `schemas/v1beta1/ledger-entry.schema.json` (+ generated types, the schema registry) | Sonnet 5.5 | Ledger entry schema; projection from catalog events; JSONL export and idempotent import; Insights v0 (acceptance and cost per kind of task, failure fingerprints, flaky tests) |
| P1-05 | Coordinator HTTP API and `factory up` | `packages/server`, `packages/cli/src/up*.ts` plus the `up` case in the CLI's arg parsing | Opus 5.5 | Hono server implementing API v0 over an injected read-model source; SSE with resume; Host/Origin checks; serves the built web app; `factory up` starts store + server on 127.0.0.1 |
| P1-06 | Web app over the real API | `apps/web` | Opus 5.5 | HTTP `FactoryClient` over API v0 with SSE reconnect; mapping from contract read models; verify-only run view; approval carry-over aligned with the server rule; fixtures still selectable |
| P1-07 | Run events onto the named catalog | `packages/runs` | GPT-6.2 Sol | The run machine consumes and produces catalog `FactoryEvent`s; every event it emits validates against `events.schema.json` |
| P1-08 | LLM judge (advisory) | `packages/judge` | Sonnet 5.5 | `llm_judge` evaluator: rubric, work item + artifact only, a different vendor's model, strict structured output, injection hardening, cost; model client interface with a fake and a model-proxy adapter |
| P1-09 | CEL `dyn` | `packages/cel`, `go/cel-wasm` | GPT-6.2 Sol | Declarable `dyn` (and lists/maps of it); open schema fields readable in expressions; rebuilt Wasm; conformance rerun |
| P1-10 | Infra follow-ups | `packages/store`, `.github/workflows`, `scripts/ci`, `docs/ci.md` | Haiku 5.5 | SQLite adapter injected by the entry point (ADR-0007); CI jobs for the Docker/SSH sandbox suite and the gateway stack, inside `CI passed` |
| P1-11 | GitHub App setup | `packages/github-app` | Sonnet 5.5 | Manifest flow (local callback, state check, code exchange, install link) and a credential store (0600 file backend, redaction); tested against a fake |

### Wave 2: Milestone 1a assembled (Wave 1 merged 2026-11-25)

**Wave 2-0 (lead), the contracts these tasks share:**

- `packages/verify/src/contract.ts`: `VerifyPullRequest(target, options) → VerifyResult`, the one function `factory gate run`, the GitHub Action and `factory up` all call, and the identity rules (`workItemIdFor`, `verifyRunIdFor` in `packages/verify/src/ids.ts`) so a laptop and an Action give the same ids and imported ledger entries merge.
- `packages/gates/src/contract.ts`: `VerifierPass.forGate` (a per-gate workspace, replacing P1-02's private map), `VerifierWorkspace.writeFile`, and `ChangeAuthor.agent` (the author's harness, vendor and model, for the judge). All optional.
- `events.schema.json`: `gate.pass_started.plan` (each gate's kind, enforcement and tier) and `stage.skipped.kind`. `gate.schema.json`: an `llm_judge` gate can't be `hard_mandatory`.
- `api.ts`: `GET /api/v0/ledger` (`LedgerResponse = LedgerEntry[]`, optional `from`/`to`).

**Decisions:**

- **Verify-only configuration is an intake source**, not a new section: `type: github.pull_request`, `filter: { labels: [...], authors: [...] }` (a PR matches on any listed label *or* any author glob), `admission: { ignore_bots: false }` (bot PRs are the point), `workflow: verify.pull-request`, a workflow whose one stage is a `gate` stage. Gates come from the workflow (inline or `.factory/gates/`), resolved with the same `extends:` rules as `factory validate`.
- **The verify-only run lifecycle:** `queued` → `verifying` → `awaiting_approval` when the pass is satisfied (the approval is a person merging on GitHub; channel `github_review`), `blocked` (`gate_failed` or `gate_error`) when it isn't, `awaiting_input` for an inconclusive mandatory gate. A new head SHA is a new artifact version and goes back to `verifying`. `change.resolved` ends the run: merged → `succeeded`, closed → `rejected`.

| ID | Task | Lane | Model | Deliverable |
|---|---|---|---|---|
| P1-12 | The verify pipeline, `factory gate run --pr N` and the GitHub Action | `packages/verify` (not `contract.ts`), `packages/cli/src/gate*.ts` + `ledger*.ts` and their wiring, `action/`, `examples/` (a `verify.pull-request` workflow and a verify intake source) | Opus 5.5 | `createPullRequestVerifier(deps)` implementing `VerifyPullRequest` with every gate package; the run lifecycle above as catalog events; `factory gate run` (exit code from the outcome, `--ledger-out`); `factory ledger import`; `action.yml` uploading the ledger JSONL as an artifact; a runner image with Bun and Node for dogfooding |
| P1-13 | Verify mode in `factory up` | `packages/intake` (new: PR poller), `packages/cli/src/up*.ts` + `github-app*.ts` and their wiring | GPT-6.2 Astra | A poller that finds matching PRs and new head SHAs (ETags, rate-limit aware, `change.resolved` on merge or close) and calls an injected `VerifyPullRequest`; `factory up --verify` wiring it to P1-12's pipeline and the store; the `rerun_gate` handler; `factory github-app create|list|delete` over P1-11; one App JWT implementation |
| P1-14 | Insights and verify runs on real data | `packages/server`, `apps/web` | Sonnet 5.5 | `GET /api/v0/ledger` from the ledger projection; the Insights screen from `@agentrail/ledger` (P1-04's name mapping); pending gate rows from `gate.pass_started.plan`; demo data that matches the engine and the lifecycle above |
| P1-15 | Contract adoption in the gate packages | `packages/gates`, `packages/verifier`, `packages/judge` | GPT-6.2 Sol | The engine emits `plan` and uses `forGate`; the verifier implements `forGate`/`writeFile` and drops its private map; the judge prefers `ChangeAuthor.agent`; the verifier's default image question settled |

P1-12 and P1-13 meet at `VerifyPullRequest`: P1-13 codes against the type with a fake and the lead wires the real one if P1-12 lands second.

### Wave 3: Milestone 1a exit (lead)

- Cross-vendor review: GPT-6.2 Astra reviews the Claude-written tasks; Fable 5.2 reviews the Codex-written ones. The lead fixes or delegates the findings.
- **1a exit check:** on a test repo, with a GitHub App the owner creates through P1-11's flow, a labeled PR gets a gate pass in Docker, an evidence-card check run, a ledger entry and a live run in the web app; the same PR passes through the GitHub Action. Needs the owner's go-ahead.

### Milestone 1b (planned when 1a lands)

`factory init`; the workflow interpreter running `dev.issue-to-pr` (agent stages through the harness drivers in sandboxes); intake from GitHub label or assignment, the web app's New work item, and cron; approvals in the web app and through GitHub review; effectors (open PR, comment, merge) through the git proxy in `factory-net` with branch-prefix enforcement; `simulate`, `replay`, `plan`, `explain`; resources (git-catalog resolver, tool allowlists, optional ARR bundles); budgets per run and OpenTelemetry spans; the rest of the UI. The live checks run before the first agent stage. The 1b exit adds the red-team issue and two weeks of dogfooding on this repo.

## Rules for Phase 1 tasks

- AGENTS.md applies. In particular: stay in your lane; signed-off commits; no push or merge; no secrets; no live agent or model runs and no calls to api.github.com (use fakes); Docker names `sf-p1-<task>-*`; tests bind `127.0.0.1:0`.
- Third-party code only from permissive licenses, pinned, recorded in `THIRD_PARTY.md` (describe the row in your report if `THIRD_PARTY.md` is outside your lane).
- New dependencies: pin exact versions, check the license is on the allow list, run `bun install`, and commit `bun.lock`. The lead regenerates it on merge.

## Integration notes (lead)

Wave 1 branches merge into `phase-1/wave-1`, which lands on `main` through a pull request.

- **P1-07 (merged, first step).** `decideCatalog`/`reduceCatalog` emit and replay `run.status_changed` for the transitions the machine can describe alone; `runDomain` still writes its own facts. Most other mappings need data only the coordinator has (stage attempts, gate pass IDs, approval bindings, lease epochs, outbox identity), so the full switch moves to the 1b workflow-interpreter task. Its prerequisites, from P1-07's mapping table in `packages/runs/README.md`:
  - a catalog event `artifact.rebased` (run, stage, old and new artifact, clean-rebase result, patch-id, authenticated last pusher), needed even when no approval exists;
  - core exposes the previous run event id to the deciding domain and appends with the decision's timestamp instead of re-reading the clock;
  - core's private `effect.succeeded` payload is reconciled with the catalog's;
  - the legacy waiver reason (non-blank) is aligned with the catalog's 10-character minimum.
- **P1-03 (merged, with lead fixes).** Fixed in review: `required_checks` counted neutral and skipped check runs as failures (branch protection counts them as passing); an unprotected base branch returned `error` (a retry, then `gate_error`) instead of a plain `fail`; `ChangeReader.readFile` returned null for binary and oversize files that exist (null means "not at this revision"; binary now returns bytes, over 1 MiB throws). Open: reading classic branch protection needs the App's **Administration: read** permission. Wave 2 decides between listing checks in the gate (the default) and asking for that permission; rulesets (`/rules/branches/{branch}`, metadata read) are not read yet. `artifactHash` is `sha256:<hex>` over the canonical git pointer (`gitPointer` in `packages/github/src/change.ts`), so a new push is a new artifact.
- **P1-08 (merged).** The judge reads its rubric from `.factory/<rubric>` at the base revision, so a change can't rewrite its own rubric. Wiring for Wave 2: register the evaluator with a model catalog, a model-proxy run token for the judge, a calibration sink into the ledger, and a CEL evaluator for `pass_when` (without one, a gate that sets `pass_when` returns `error`). model-proxy routes only Anthropic and OpenAI today, so a `google/*` judge returns `error`. Requests, for the lead: the author's agent model on `Change` (the cross-vendor rule falls back to guessing from bot logins); forbid `hard_mandatory` for `llm_judge` in `gate.schema.json` (today it's a run-time `error`); a ledger home for `judge.calibration` records.
- **P1-09 (merged, with lead integration).** The CLI now reuses `@agentrail/cel`'s declaration types (`packages/cli/src/seams.ts`) and no longer warns that open fields can't be read; ADR-0008 has the Phase 1 note.
- **Flaky broker tests (fixed by the lead).** Two race tests in `packages/broker` started a refresh with 30 ms of fake latency, slept 5 ms, then ended the run or changed the grant. Under load (many agents running suites at once) that order broke, and three agents saw intermittent failures. The fake authorization server now takes a `refreshGate`, and the tests hold the refresh open with `holdFirstRefresh()` instead of racing a timer.
- **P1-11 (merged).** For Wave 2 (P1-13): the `factory github-app create|list|delete` CLI commands (browser opener, save to the file store, print the install link, wait for the installation id). Keep one App JWT implementation: `packages/github-app` (`signAppJwt`, PKCS#1 wrapped to PKCS#8 by hand) and `packages/github` (`appTokenProvider`, via `node:crypto`) both have one. The 1b permission preset needs `issues: write` before the factory comments on issues. Credentials live in `~/.config/agentrail/github-apps/<slug>@<host>.json` (0600). Unverified until the owner's live run: GitHub accepting a `127.0.0.1` redirect URL, an inactive webhook in the manifest, and the GHES form paths.
- **Flaky GitHub client test (fixed by the lead).** "interrupts rate waits at the overall request timeout" gave the whole request 50 ms, which a loaded machine can spend before the first request arrives. It now uses a 1 s budget against a 30 s `Retry-After`.
- **P1-04 (merged).** New catalog events: `change.resolved` (a PR merged or closed outside the factory's effectors; verify-only runs need it), `change.reverted`, and `ledger.entry_imported` (imports go through the log, so the ledger stays rebuildable). Follow-ups:
  - Wave 2 (P1-12, P1-13) writes what the ledger reads: `change.resolved` (with the head's `artifactHash`) and `change.reverted` on `run:<id>`; the verify-only work item's `requester` is the PR author; gate passes use `trigger: verify_only`; Action runs set `provenance: { kind: "github_action", repo, workflowRunId }`.
  - P1-14 maps the web prototype's Insights names onto the ledger's (`merged_untouched` → `accepted_untouched`, `closed` → `rejected`, `no_op` → `abandoned`, the new `pending`, milliseconds instead of minutes); the full table is in P1-04's report, summarized in `packages/ledger/README.md`.
  - core's engine reserves `effect.succeeded` for its outbox result, which clashes with the catalog's `effect.succeeded` (also found by P1-07). Resolve it with the 1b interpreter work.
  - `factory validate` doesn't know the `LedgerEntry` kind or `.jsonl` yet; its invalid fixtures sit in `packages/ledger/test/fixtures/invalid/` until it does.
  - The projection is one global row rewritten on every event, so its cost grows with the number of runs. Fine for solo; split it before Phase 2. `humanReviewMs` stays empty until an event carries review time.
- **P1-10 (merged, with lead integration).** `openSqlite(open, path)`: the entry point passes the driver from `@agentrail/store/sqlite-bun` or `@agentrail/store/sqlite-node`, and the store no longer checks the runtime. This closes two Phase 0 follow-ups (SQLite injection; CI not running the sandbox and gateway suites). The lead updated the callers written in parallel against the old signature (`packages/ledger/test/core.test.ts`, `packages/runs/test/catalog.test.ts`, `packages/runs/scripts/engine-smoke.ts`) and `packages/core/README.md`. The two new CI jobs (`sandbox-suite`, `gateway-stack`) run on every PR and on `main`, inside `CI passed`. Their first real run is this batch's PR; unverified until then: Compose v2 and `ssh-keygen` on `ubuntu-latest`, the gateway's read-only containers running as the runner's UID, and Docker Hub rate limits. The suites keep their Phase 0 container names and ports.
- **Flaky harness-isolation test (fixed by the lead).** `live-plumbing.test.ts` started its proxy on the fixed port 55611, so concurrent checkouts collided and the losing run printed nothing. Each run now takes a free port.
- **P1-02 (merged).** Each execution gate gets its own fresh sandbox, so gates in one tier can't see each other's changes to a checkout. To get there without a contract change, the provider keeps a private map from the `VerifierWorkspace` it hands the engine to a per-gate factory (with `writeFile`, used by `fail_to_pass` to put head's tests onto base). **The engine must pass that object to evaluators unwrapped;** a wrapper loses per-gate sandboxes and `fail_to_pass`'s overlay. Wave 2: make this explicit in the contract (a per-gate workspace and `writeFile`) and drop the private map. Also for Wave 2: the default image is `python:3.13-slim`; dogfooding this repo needs a runner image with Bun and Node. The Docker integration test runs in CI's two test jobs, because `CI=true` turns it on; watch the job times. Unverified: authenticated HTTPS fetches; named egress allowlists need an adapter that enforces them.
- **P1-05 (merged, with lead integration).** `factory up` serves API v0 and the web app on `127.0.0.1:7347` (`--demo`: in-memory store with five verification runs). The lead switched its entry point and tests to `openSqlite(open, path)` (P1-10), checked the compiled binary, and wrote the server's choices into `api.ts`: a stream without `Last-Event-ID` starts at the beginning of the log; `lastEventId` as a query parameter for EventSource's first connection; 400 for a malformed id and 410 for an unknown one; `x-factory-event-head` (`EVENT_HEAD_HEADER`) on GET routes for snapshot-then-stream; 202 for accepted actions, 501 without a handler. Follow-ups:
  - P1-06 must match those SSE rules, and Vite's dev proxy must set `changeOrigin` and rewrite `Origin`, or the server's Host/Origin checks reject it.
  - The catalog read models (`RunSummary`, `EvidenceCard`, `InboxItem`) are folded in `packages/server/src/projection.ts`, in memory at startup, because core has none. Move them into core with the 1b interpreter; core also needs a public paged history read and an append notification (the server reaches into `store.transaction(tx.historyPage)` and polls).
  - Catalog gaps: `gate.pass_started` should carry each gate's `kind` and `enforcement` (pending rows are guessed as `command`/`hard_mandatory` until a result arrives), and `stage.skipped` the stage `kind`.
  - Unverified: rendering under the CSP in a real browser (it allows inline styles for the UI kit's `<style>` elements), `coreSource` on Postgres, Linux and Windows.
- **P1-01 (merged; finished by the lead).** The agent's run ended on a model API error after its 259 tests and 28 mutation checks passed, before it wrote the README and committed. The lead reviewed the engine (tier order, the stop after the first tier with a mandatory failure, judge gating, enforcement, one error retry), confirmed it hands evaluators the verifier's workspace object unwrapped (so P1-02's per-gate sandboxes and `fail_to_pass` overlay work), wrote `packages/gates/README.md` and committed it. A tier always finishes once started, so the agent hears every failure of that tier at once.
- **P1-06 (merged, with lead integration).** The web app runs over API v0 with SSE resume and falls back to demo data when no server answers. The lead added Timeline sentences for P1-04's three new events (the typecheck requires one per catalog type), pointed the dev proxy at `factory up`'s default port 7347 (the agent assumed 7400), made **Team** the default scope (§5.10: team-wide, with "mine" as a filter; with "mine" a solo user verifying other agents' PRs saw an empty board), and added a favicon. **Wave 1 checkpoint, checked in headless Chrome against `factory up --demo`:** the board and a run's Gates tab render from the real API under the server's CSP, the status reads "live", a run finished live while the page was open, and the console has no errors (screenshots: `docs/ui/screens/factory-up-*.png`). For Wave 2:
  - pending gates show a guessed kind (`diff_limits` as `command`) until `gate.pass_started` carries each gate's kind and enforcement;
  - the demo data shows an external gate passed after a static mandatory failure, which the engine never does; make the demo match the engine;
  - "Re-run" calls `rerun_gate`, which answers 501 until verify mode adds a handler;
  - decide the verify-only run lifecycle: the demo leaves a passed verification in `awaiting_approval`, but verify-only runs have no factory approval (the merge happens on GitHub);
  - the bundle is about 1 MB (295 kB gzipped); split it later.
- **P1-01 × P1-09 (fixed by the lead).** P1-01 branched before CEL had `dyn`, so its policy gate printed "the CEL engine has no `dyn` yet" and a test asserted that `work.params` can't be read. With P1-09 merged the expression compiles; a work item without `params` now fails at evaluation with CEL's own `missing field "params"`. The stale hint is gone and the test checks the new behaviour. Found by running both full suites on the integrated branch (1,308 Vitest and 1,312 Bun tests passed; this was the one failure on each).
- **P1-13 (merged, with lead integration).** `factory up --verify` polls PRs (per-page ETags, rate-limit backoff, a newer head supersedes a queued one, cursor persisted under the state directory), records merges and closures as `change.resolved` through `coreSource`, and handles `rerun_gate`. `factory github-app create|list|delete`. Both GitHub packages now sign App JWTs with `@agentrail/github-app`'s `signAppJwt`. The lead added the missing workspace dependencies (cli → github, github-app, intake, verify; github → github-app) and the CLI README sections. **To wire when P1-12 lands:** the verifier is constructed at one marked place, `packages/cli/src/up-verify.ts`, which returns "verify pipeline not wired" until then. **To reconcile with P1-12:** P1-13 reads `filter.repos` from `github.pull_request` intake sources to choose repositories; P1-12 defines that filter's other keys (`labels`, `authors`).
- **P1-14 (merged, with lead integration).** `GET /api/v0/ledger`; Insights computed with `@agentrail/ledger`; pending gate rows from `gate.pass_started.plan`, and gates a stopped pass never ran shown as "not run" with the engine's reason; demo data that follows the engine's tier and stop rules and the verify-only lifecycle, with four weeks of resolved history; checked in headless Chrome with no console errors. The lead added a `./insights` export to `@agentrail/ledger` so the web app imports it as a package (the index would pull Ajv and every schema into the bundle; the bundle stays 1,024.7 kB), and removed the Wave 2-0 test filter now that the client uses the ledger route. **Open, to settle with P1-12:** the demo ends a run with `change.resolved` followed by `run.status_changed` (reasons `change_merged`/`change_closed`), but P1-13's poller appends only `change.resolved`, and it can't write the status change because it doesn't know the run's current status. The run's owner, P1-12's pipeline, should own that transition. Contract requests for later: a `not_run` state (with reason) on `GateRow` and a `notRun` count on `GateSummary`, so list views can tell it from pending; a resolution field on `RunSummary`, since the reason codes `change_merged`/`change_closed` aren't defined anywhere yet.

