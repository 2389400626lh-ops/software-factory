# P1-R2c: Milestone 1b System Review (Security, Artifact & Decision Traces, Consistency)

**Branch:** `t3/milestone-1b-system-review` (base `c91869b`, main after Wave 7 + Wave 8 contracts)  
**Scope:** End-to-end credential boundaries, artifact integrity from push to merge, human decision flow from web UI to event log, and cross-layer consistency across contracts, workflow engine, server, CLI, effectors, and web app.

## Summary & Verdict

**Verdict: Needs fixes before Milestone 1b sign-off.**

The core architecture is sound: the GitHub App private key and upstream model API keys never enter agent sandboxes, `sfrun_` tokens are swapped outside the sandbox by the Go egress gateway (`gateway.go`) or local forwarder, the `factory-net` Unix socket is `0600` inside a `0700` directory with an in-memory per-session secret path, `github.merge_pull_request` pins `headSha` on both REST merge and GraphQL merge-queue enqueue, and the HTTP API enforces loopback `Host`, same-origin `Origin`, CSP, and blob-reference gating.

However, tracing credentials, artifacts, and decisions across package boundaries surfaced **4 high**, **13 medium**, and **5 low** findings that must be fixed before running untrusted agent workloads or relying on Milestone 1b approvals:

- **Security & isolation:** Docker verifier sandboxes run as `root` with full default Linux capabilities and no `no-new-privileges` (`SYS-01`); the dev loopback `keySwapForwarder` injects the real `sfrun_` run token on completely unauthenticated requests (`SYS-05`); and the git-proxy credential callback hardcodes a +30 min expiry for cached GitHub installation tokens that may have only 61 s left (`SYS-06`).
- **Policy & decision integrity:** `decideRun` reconstructs a bare `ApprovalState.opened` without copying policy `channels`, `decisions`, `order`, or `require` rules, so `review_high` (`channels: [web]`) accepts `github_review` approvals and `order: "sequential"` accepts out-of-order approvals (`SYS-02`); `resolve_gate` accepts nonexistent/unrun gate names (`SYS-08`); and earned autonomy is never passed to `approvals.open` (`SYS-16`).
- **Artifact & workflow integrity:** Standalone `kind: "gate"` workflow stages deadlock permanently with `pass.artifactHash = ""` (`SYS-03`); `github.open_pull_request` recovery (`findByHead`) can bind a run to a closed or wrong-base PR (`SYS-04`); `rerun_gate` without a gate name never bypasses the gate cache (`SYS-07`); and `github.revert` ignores `params.pullRequest` and `params.reason` (`SYS-17`).
- **Cross-layer consistency:** `isRefusal` omits `"invalid_decision"` (returning HTTP 500, `SYS-09`); verify-only servers answer `200 []` on `GET /api/v0/work-items` and omit `health.capabilities`, causing the web app to enable all agent actions (`SYS-10`); Inbox offers `retry` on `blocked: gate_failed` (which the engine refuses) and disables `answer` for the factory owner (`SYS-11`); agent questions with `< 2` options crash schema validation in `core/engine.ts` (`SYS-12`); agent transcripts (`SYS-13`) and plan line comments (`SYS-14`) are dropped before events/projections; and evidence card `gateSummary` disagrees between GitHub check runs and the web app (`SYS-15`).

---

## 1. Credential Map

Every credential traced from entry to all six boundaries: **(A) sandbox** (files, env, `docker inspect`), **(B) event payloads**, **(C) blob store & `/api/v0/blobs/:hash`**, **(D) logs & transcripts**, **(E) web app**, and **(F) GitHub** (PR bodies, comments, check runs).

| Credential | Where it lives | Where it may go | Boundaries checked (cannot cross) & gaps found |
| --- | --- | --- | --- |
| **GitHub App private key** (PEM) & **installation tokens** (`ghs_…`) | Private key: OS keychain or `0600` encrypted/mode-checked file via `@agentrail/github-app` (`store.ts`), wrapped in `Secret` (`secret.ts` — `toString`/`toJSON` return `[redacted]`). Installation token: in-memory cache in `appTokenProvider` (`packages/github/src/auth.ts`), refreshed on demand. | Private key: in-process RS256 App JWT signing (`packages/github-app/src/jwt.ts`, `packages/github/src/auth.ts`) → `POST /app/installations/:id/access_tokens`. Installation token: host-side `GitHubClient` (`Authorization: Bearer`), host-side verifier `git fetch` (`GIT_CONFIG_PARAMETERS` / askpass via `gitAuthFor`), and `factory-net` git-proxy session registration over the `0600` Unix socket (`up-agents.ts:512-520`, `packages/net/src/git-proxy.ts`). | **(A) Sandbox:** Private key never passed; installation token stays in `factory-net` on host and never enters container env, files, or `docker inspect` (`up-docker-gateway.ts`, `agent-stage/src/sandbox-spec.ts`, `harness/src/driver.ts:findRawCredentials`). Verifier fetch runs host-side before container mount (`verifier/src/checkout.ts`). **(B) Events:** Never emitted. **(C) Blobs:** Never written; `up-github.ts`/`github-app/src/http.ts:scrubSecrets` strips PEM/JWT/token shapes on errors. **(D) Logs/transcripts:** `Secret` redacts accidental interpolation; `github-app/src/http.ts:refusal` drops upstream response bodies on auth failures; `agent-stage/src/secrets.ts` registers redactions. **(E) Web app:** Never exposed by any `/api/v0/*` route. **(F) GitHub:** Sent only in `Authorization` header to configured GitHub API host (`github/src/client.ts`), never in PR bodies/comments/check runs. **Gap (`SYS-06`):** `up-agents.ts:515` hardcodes `expiresAt: now() + 30 * 60_000` for cached installation tokens, causing stale credentials in the git proxy. |
| **Upstream model API keys** (`ANTHROPIC_API_KEY`, `OPENAI_API_KEY`) | Host process `env` only (`packages/cli/src/up-model-proxy.ts`), read once into in-memory `Map<Vendor, string>` inside `@agentrail/model-proxy` (`proxy.ts`). | Host-side `model-proxy` outbound `fetch` to Anthropic (`x-api-key`) / OpenAI (`Authorization: Bearer`) APIs only. | **(A) Sandbox:** Blocked in three layers: `up-docker-gateway.ts:45` and `up-sandboxes.ts:139` pass only `PATH`/`LANG`; `harness/src/protocols.ts:131,217` sets only `MODEL_PROXY_PLACEHOLDER_KEY`; `harness/src/exec-driver.ts:88` rejects any real value in `CREDENTIAL_ENV_VARS` (`secret_in_env`); `agent-stage/src/secrets.ts:41` rejects any registered credential in sandbox env/files. Not in `docker inspect` (`gateway.ts` only receives the per-run `sfrun_` token, never vendor keys). **(B) Events:** Never emitted. **(C) Blobs:** Never stored. **(D) Logs/transcripts:** `model-proxy/src/proxy.ts` never echoes upstream auth headers or error bodies with keys. **(E) Web app:** Never served. **(F) GitHub:** Never sent. **Verified clean.** |
| **Per-run model-proxy token** (`sfrun_<64 hex>`) | In-memory `TokenRegistry` in `packages/model-proxy/src/registry.ts` (HMAC/hash lookup, bound to `runId`, revoked on terminal run by `watchRuns` in `up-agents.ts:637`). Passed in memory to `up-docker-gateway.ts:53` (`bindings` map) or `keySwapForwarder` (`up-sandboxes.ts:81`), and to `createProxyJudgeModel` (`judge/src/proxy-model.ts`) if judge is configured. | Docker mode: written once over `stdin` (`fd 0`, never env or CLI args!) to the per-attempt `agentrail-egress-gateway` sidecar (`packages/sandbox/src/gateway.ts:133-148`, `go/factory-net/internal/gateway/gateway.go`), which swaps `MODEL_PROXY_PLACEHOLDER_KEY` → `sfrun_…` only for the exact `127.0.0.1:<port>` authority. Local dev mode: held in memory by `keySwapForwarder`. | **(A) Sandbox:** Never in agent container env, files, or `docker inspect` (gateway receives config via `docker run -i` stdin and has its own sidecar container; `docker inspect` of both agent and gateway containers shows no token). **(B) Events:** Never emitted. **(C) Blobs:** Never written; `agent-stage/src/secrets.ts:17` includes `/\bsfrun_[a-f0-9]{64}\b/` in `CREDENTIAL_SHAPES`. **(D) Logs/transcripts:** `proxy-model.ts:132-135` returns only status + error type; `gateway.go` does not log auth headers. **(E) Web app:** Never served. **(F) GitHub:** Never sent. **Gap (`SYS-05`):** Dev loopback `keySwapForwarder` (`up-sandboxes.ts:100-101`) injects the real `sfrun_` token when a request sends *no* `x-api-key`/`Authorization: Bearer` header. |
| **Git proxy session secret URL** (`http://127.0.0.1:<port>/s/<random>/<slug>.git`) | Created per attempt in `factory-net` (`go/factory-net/internal/gitproxy/session.go`), returned over the `0600` Unix socket to `agent-stage/src/git.ts:69`, revoked when the attempt closes (`closeSession`). | Enters the **agent sandbox** intentionally (as the git remote URL inside the attempt checkout so the agent can `git push` to its single allowed `refs/heads/factory/<runId>/<stageId>` branch via the gateway's loopback route). Never valid for any other ref or repo, and expires/revokes on attempt completion. | **(A) Sandbox:** Intentionally present in the sandbox's `.git/config` for the single attempt's ref; scoped to `pushRefs: [refs/heads/factory/<runId>/<stageId>]` enforced by `go/factory-net/internal/gitproxy/packet.go` and `http.go`. **(B) Events:** `agent-stage/src/executor.ts` calls `sessionUrlSecrets(url)` (`secrets.ts:75`) and `guard.redact(...)` on summaries, errors, questions, no-op reasons, and harness events; `gitChange` records only canonical `repo`, `ref`, `baseSha`, `headSha`. **(C) Blobs:** Redacted from transcript events before upload (`executor.ts:863`). **Low gap (`SYS-18`):** `archiveState` (`resume-state.ts:78-121`) archives raw harness session files into `BlobStore` without running `guard.redact`; mitigated at HTTP boundary because `projection.ts:701-706` never adds `harness/resume` to `blobReferences` (so `/api/v0/blobs/:hash` returns 404). **(D) Logs/transcripts:** `gitproxy/http.go:173` redacts paths/refs; `executor.ts:863` redacts harness events before pushing to transcript. **(E) Web app:** Never served. **(F) GitHub:** Never published. |
| **`factory-net` control Unix socket** | Created by `go/factory-net/internal/node/socket.go:34-46` with `umask` / `0600` permissions inside a `0700` directory under `<stateDir>/net/` (`packages/cli/src/up-git-proxy.ts`). | Host-side coordinator (`packages/net/src/git-proxy.ts`) only, to open/close git sessions and query `sessionPushes`. | **(A) Sandbox:** Never bind-mounted into agent or verifier containers (`docker.ts` mounts only the per-attempt gateway relay volume `gatewaySocketDir` readonly; `up-docker-gateway.ts` exposes only loopback HTTP ports of model proxy and git proxy). **(B) Events:** Socket path never emitted. **(C) Blobs:** Never written. **(D) Logs/transcripts:** Only startup/warning messages on CLI stderr. **(E) Web app:** Never exposed. **(F) GitHub:** Never sent. **Verified clean.** |

---

## 2. Artifact Trace: One Change from Push to Merge

Tracing a single `git/change` artifact from agent commit to GitHub merge, checking every point where a different head or stale result could slip in:

1. **Agent push through git proxy** (`packages/agent-stage/src/git.ts`, `go/factory-net/internal/gitproxy/{http.go,packet.go}`):
   - Agent pushes to its session URL; `gitproxy/packet.go` parses the pkt-line ref-update commands and rejects any ref outside `session.PushRefs` (`refs/heads/factory/<runId>/<stageId>`), any delete (`0000…`), and any force-push if disallowed, recording `{ Ref, OldSHA, NewSHA }` in `sessionPushes`.
   - `agent-stage/src/executor.ts` reads the pushed head from `gitProxy.sessionPushes(sessionId)` (never trusting what the agent printed).
2. **`GitChange` artifact hash** (`packages/agent-stage/src/hash.ts` & `packages/workflow/src/canonical.ts:gitChangeHash`):
   - Both compute `sha256` over canonical JSON of `{ repo, ref, baseRef, baseSha, headSha }`.
   - `packages/workflow/src/decide.ts:747-754` independently recomputes `gitChangeHash(a.git) === a.hash`, checks `a.git.ref === refs/heads/factory/<runId>/<stageId>`, and checks `a.git.repo === workItem.repo`. If a new version is submitted (`recordArtifact`, `decide.ts:793-804`), every open or satisfied approval bound to the previous hash emits `approval.invalidated`.
3. **Gate pass on that exact head** (`packages/workflow/src/scheduler.ts:432-479`, `packages/verify/src/gate-runner.ts`):
   - **Bug (`SYS-03`):** For a standalone `kind: "gate"` stage, `packages/workflow/src/state.ts:283-289` looks up `git/change` by `a.stage.id === p.stage.id` instead of `currentChange(s)`, yielding `artifactHash: ""` and deadlocking the scheduler forever. (For inline `gates:` on an `agent` stage like `dev.issue-to-pr`, `a.stage.id === p.stage.id` matches.)
   - **Bug (`SYS-01`):** For Docker execution gates, `packages/verify/src/evaluators.ts:201-204` builds `createDockerProvider` without `untrusted: true`, running verifier containers as `root` without `--cap-drop=ALL` or `--security-opt=no-new-privileges`.
   - **Bug (`SYS-07`):** Gate caching in `packages/gates/src/engine.ts` keys on `(artifactHash, definitionDigest)`, which prevents cross-head reuse; however, `coordinator.ts:235` only calls `scheduler.rerun(...)` when `action.gate !== undefined`, so `rerun_gate` without a gate name ("Re-run all gates") silently serves cached results.
   - **Bug (`SYS-08`):** `resolve_gate` (`decide.ts:1709`) accepts nonexistent/unrun gate names because the guard only runs when `p.results[action.gate] !== undefined`.
4. **Evidence card & readiness headline** (`packages/verify/src/card.ts`, `packages/github/src/check-runs.ts`, `packages/server/src/projection.ts`):
   - `evidenceRows` and `projection.ts` compute the same `evidenceHash = sha256(canonical({ artifactHash, rows }))` and share `readinessOf`.
   - `checkConclusion` (`github/src/check-runs.ts:28`) and `readinessOf` (`verify/src/card.ts:241-247`) both refuse to report green if any non-shadow gate row's `artifactHash` differs from the card's bound artifact hash.
   - **Bug (`SYS-15`):** `card.ts:summaryOfRows` skips `shadow` gates and counts not-run gates as `pending`, while `projection.ts:summarizeGates` counts `shadow` gates in `total`/`passed`/`advisory` and excludes not-run gates from `pending`.
5. **Draft PR creation** (`packages/effectors/src/pulls.ts:openPull`):
   - **Bug (`SYS-04`):** `findByHead` (`pulls.ts:48-64`) queries `state: "all"` and falls back to `matches[0]` without checking `pull.state === "open"` or `pull.base.ref === base`. A previously closed PR on the branch (or a manually opened PR targeting a different base) gets bound as the run's PR instead of opening a new draft PR.
   - Note also: `markReady` (`pulls.ts:224-246`) does not verify `pull.headSha === change.git.headSha` before clearing draft status (though `merge` catches head drift later).
6. **Approval bound to the artifact hash** (`packages/workflow/src/decide.ts:1277-1381`, `packages/approvals/src/policies.ts`, `packages/cli/src/up-reviews.ts`):
   - `decideApproval` verifies `sameBindings(action.bindsTo, approval.bindsTo)` AND `m.s.artifacts[b.name]?.hash === b.hash` (catching stale approvals after any new push/version), plus separation-of-duties floor (`requester`, `initiator`, `agent`, `lastPusher`).
   - `up-reviews.ts:109-115` + `approvals/src/github-review.ts` only maps GitHub reviews whose `commit_id === change.git.headSha` (ignoring reviews made on older commits).
   - **Bug (`SYS-02`):** `decide.ts:1325-1361` drops policy `channels`, `decisions`, `order`, and `require` when constructing `ApprovalState.opened`, so `github_review` can approve `review_high` (`channels: [web]`) and sequential quorum order is unenforced.
   - **Bug (`SYS-16`):** `decide.ts:1140-1150` never passes `autonomy` to `approvals.open`, so earned auto-approval can never trigger.
7. **Merge pinned to head SHA** (`packages/workflow/src/decide.ts:634-682`, `packages/effectors/src/merge.ts`):
   - `startEffect` requires a `satisfied` approval bound to the current artifact hash (`satisfiedFor`) and stamps `approvalId` and `artifactHash` on `effect.requested`. `effectStarted` checks `m.actor.kind === "effector" && m.actor.approvalId === fx.approvalId`.
   - `merge.ts:32-36` re-verifies `approval.bindsTo` contains `{ name: change.name, hash: change.hash }`.
   - **Force-push after approval:** Caught! `merge.ts:58` checks `pull.headSha !== headSha` (`head_moved`), REST `PUT /pulls/:n/merge` passes `sha: headSha` (409 → `head_moved`), and GraphQL `enqueuePullRequest` passes `expectedHeadOid: headSha`.
   - **PR base branch retargeted on GitHub:** Caught! `merge.ts:59-63` checks `base !== branch(baseRef)` (`base_moved`).
   - **Base branch tip moved forward (rebase / concurrent merge to `main`):** **Not caught (`SYS-19`):** `merge.ts` checks `baseRefName`, not `baseRefOid === change.git.baseSha`. Without GitHub branch protection requiring up-to-date branches (or a merge queue), GitHub will merge the approved head onto an unverified newer `main` tip.
   - **Merge queue:** **Premature completion (`SYS-19`):** `merge.ts:75-93` returns `{ ok: true, result: { status: "queued" } }`, which `decide.ts:1412-1425` treats as `effect.succeeded` and marks the run `succeeded` before the merge queue actually merges the PR.
   - **Post-merge revert:** **Wiring mismatch (`SYS-17`):** `decide.ts:1748` emits `params: { reason, pullRequest: fx.result }`, while `pulls.ts:176, 272` looks for `params.number` and ignores `params.reason`.

---

## 3. Decision Trace: From Screen to Event

### A. Approval (`approve` / `request_changes` / `reject`)
1. **Web app** (`apps/web/src/screens/InboxScreen.tsx`, `RunDetailScreen.tsx`, `AgentDecisionTab.tsx`, `PlanReviewScreen.tsx`, `model/decisions.ts`, `data/actions.ts`, `data/http-client.ts`):
   - Displays `ApprovalView` from `GET /api/v0/runs/:id` and gates buttons on `approval.viewer.canDecide` (showing `REFUSAL_TEXT[approval.viewer.refusal]`).
   - On submit, sends `POST /api/v0/runs/:id/actions` with `Idempotency-Key: <uuid>`, `Origin: http://127.0.0.1:<port>`, and `{ kind: "decide", approvalId, decision, bindsTo, comment?, comments? }`.
   - Enforces `MIN_REASON = 10` on `reject` (`decisions.ts:107`), non-empty comment on `request_changes`.
2. **Server** (`packages/server/src/app.ts:149-160, 252-286`, `requests.ts:52-62, 100-110`):
   - Validates `Host` (`127.0.0.1:<port>` or `localhost:<port>`), `Origin` (`http://<host>`), `Content-Type: application/json`, 16 KiB body limit, and strict field allowlist in `parseAction`.
   - Passes `options.me` as `actor` and `Idempotency-Key` header (never accepting `actor` or `channel` from the request body, so browsers cannot spoof identity or `github_review`).
   - **Bugs:** `isRefusal` omits `"invalid_decision"`, returning HTTP 500 instead of 409 (`SYS-09`). `projection.ts:470-476` never projects `approval.decided.comments` (`SYS-14`). `agent-views.ts:40` double-counts decisions with `group === undefined` across multiple groups and ignores `expiresAt` (`SYS-22`).
3. **Engine** (`packages/workflow/src/coordinator.ts:190-244`, `decide.ts:1277-1381`):
   - Checks `actor.kind === "user"`, previews refusal, and handles idempotency replay via `core/engine.ts` receipts under `act:<runId>:<key>`.
   - Checks `approval.status === "open"`, `sameBindings`, artifact current hash, non-empty comment on `request_changes`/`reject`, and separation-of-duties floor before calling `deps.approvals.decide`.
   - **Bugs:** Drops policy `channels`, `decisions`, `order`, `require` (`SYS-02`); drops `comments[]` from `approval.decided` (`SYS-14`); blocks requester self-withdrawal (`reject`) before `approvals.decide` (`SYS-20`); accepts 1-char `reject` reason while contract/UI specify ≥10 (`SYS-20`).
4. **Recorded events:** `approval.decided`, followed (when closed) by `approval.satisfied` + `stage.completed` + `advance` (or `retryAgent` on `changes_requested`, or `run.status_changed -> rejected` on `reject`).

### B. Answering a Question (`answer`)
1. **Web app** (`InboxScreen.tsx:413`, `AgentDecisionTab.tsx:194`, `data/actions.ts:78-84`):
   - Sends `{ kind: "answer", questionId, text }` with `Idempotency-Key`.
   - **Bug (`SYS-11`):** In `InboxScreen`, `rowAnswer` disables the button whenever `projection.ts:959, 974` sets `disabledReason` (`!samePrincipal(question.owner, viewer)`), blocking the factory owner from answering a question on another user's run even though the engine allows it. (`AgentDecisionTab.tsx:192` only checks `caps.actions.has("answer")`, so the two screens also disagree with each other.)
2. **Server** (`requests.ts:63`): validates `{ questionId: ID, text: non-blank }`, calls `coordinator.act`.
3. **Engine** (`decide.ts:1564-1580`): `requireSteerer` allows `requester`, `initiator`, or `identity.owner`; verifies `cur.kind === "question"` and `q.questionId === action.questionId` (refuses stale question with `stale_binding`).
4. **Recorded events:** `run.input_received` (`{ runId, questionId, answer }`) → `startAgent` for next attempt. (Note `SYS-21`: `state.ts:441` and `scheduler.ts:266` do not forward the question text in `AgentStageRequest.answer.question` yet.)

### C. Waiving a Gate (`waive_gate`)
1. **Web app** (`GatesTab.tsx:238-241, 315-328, 358-411`, `data/actions.ts:94-105`):
   - Shown only for `enforcement === "soft_mandatory"` gates with `result === "fail" | "error"`. Disables button if `me.id === run.requesterId` and requires `reason.trim().length >= 10`.
   - Maps UI `{ kind: "waive", gate, reason, artifactHash }` → wire `{ kind: "waive_gate", gate, artifactHash, reason }` with `Idempotency-Key`.
   - Note: `GatesTab` only checks `me.id === run.requesterId`, not `overrideActors` or `startedById`/`lastPusherId` (the engine enforces the full rule and returns `separation_of_duties` or `not_eligible` 409).
2. **Server** (`requests.ts:49, 67`): validates `gate` (identifier), `artifactHash` (`sha256:…`), `reason` (non-blank).
3. **Engine** (`decide.ts:1659-1696`): verifies `cur.kind === "blocked"` (`gate_failed` or `gate_error`), verifies `pass.artifactHash === action.artifactHash && currentChange(s)?.hash === action.artifactHash` (`stale_binding`), verifies `enforcement === "soft_mandatory"`, verifies gate failed/errored/inconclusive, requires `reason.trim().length >= 10`, and calls `requireOverride` (enforcing separation of duties against `requester`, `initiator`, `agent`, `lastPusher` AND membership in `overrideActors ?? [owner]`).
4. **Recorded events:** `gate.waived`, then `reconsider(m, pass)` either starts a new `verifying` pass for any remaining unrun mandatory gates or advances via `passSatisfied`.

---

## 4. Findings Table

| ID | Severity | Area | Owning package | Title |
| --- | --- | --- | --- | --- |
| `SYS-01` | **High** | Security / Isolation | `@agentrail/verify` | Docker verifier sandboxes run as `root` without `--cap-drop=ALL` or `--security-opt=no-new-privileges` |
| `SYS-02` | **High** | Security / Approvals | `@agentrail/workflow` | Workflow engine drops approval policy `channels`, `decisions`, `order: "sequential"`, and `require` rules on `decide` |
| `SYS-03` | **High** | Artifact / Workflow | `@agentrail/workflow` | Standalone `kind: "gate"` workflow stages deadlock permanently with `pass.artifactHash = ""` |
| `SYS-04` | **High** | Artifact / Effectors | `@agentrail/effectors` | `github.open_pull_request` recovery (`findByHead`) can bind a run to a closed PR or a PR targeting another base branch |
| `SYS-05` | **Medium** | Security / Credentials | `@agentrail/cli` | Dev loopback `keySwapForwarder` injects the real `sfrun_` run token on unauthenticated requests |
| `SYS-06` | **Medium** | Credentials / Lifecycle | `@agentrail/cli` | Git-proxy credential callback hardcodes +30 min expiry for cached GitHub installation tokens |
| `SYS-07` | **Medium** | Artifact / Gate Cache | `@agentrail/workflow` | `rerun_gate` without a gate name ("Re-run all gates") never bypasses the gate cache |
| `SYS-08` | **Medium** | Decision / Gates | `@agentrail/workflow` | `resolve_gate` accepts nonexistent or unrun gate names |
| `SYS-09` | **Medium** | Consistency / API | `@agentrail/server` | Server `isRefusal` omits `"invalid_decision"`, turning a 409 `ActionRefusal` into HTTP 500 with no `code` |
| `SYS-10` | **Medium** | Consistency / API | `@agentrail/server` | Verify-only server answers `200 []` on `GET /api/v0/work-items` and omits `health.capabilities`, misidentifying itself as an agent server |
| `SYS-11` | **Medium** | Consistency / Inbox | `@agentrail/server` | Inbox offers `retry` on `blocked: gate_failed` agent runs (engine refuses it) and disables `answer` for the factory owner |
| `SYS-12` | **Medium** | Consistency / Schema | `@agentrail/workflow` | Engine emits schema-invalid `run.input_requested` when an agent supplies `< 2` (or blank) `options`, crashing the transaction |
| `SYS-13` | **Medium** | Consistency / Blobs | `@agentrail/workflow` | Agent stage transcripts are dropped by the workflow engine and never exposed on `RunDetailResponse.transcripts` or `/api/v0/blobs/:hash` |
| `SYS-14` | **Medium** | Consistency / Plan | `@agentrail/workflow` | Plan review line comments (`comments[]`) are flattened and dropped from `approval.decided` and `ApprovalView` |
| `SYS-15` | **Medium** | Consistency / Evidence | `@agentrail/server` | Evidence card `gateSummary` disagrees between GitHub check runs (`@agentrail/verify`) and the web app (`@agentrail/server`) |
| `SYS-16` | **Medium** | Consistency / Autonomy | `@agentrail/workflow` | Live engine never passes `autonomy` to `approvals.open`, and `simulate` uses `simpleApprovalPolicies`/`simpleBudgetPolicy` |
| `SYS-17` | **Medium** | Artifact / Effectors | `@agentrail/effectors` | `github.revert` ignores `params.pullRequest` (emitted by `decide.ts`) and omits `params.reason` from the revert PR body |
| `SYS-18` | **Low** | Security / Blobs | `@agentrail/agent-stage` | Harness resume state archives are written to `BlobStore` without secret redaction (mitigated at HTTP boundary) |
| `SYS-19` | **Low** | Artifact / Merge | `@agentrail/effectors` | `github.merge_pull_request` does not verify `baseRefOid === baseSha`, and merge queue marks runs `succeeded` on enqueue |
| `SYS-20` | **Low** | Consistency / Decisions | `@agentrail/workflow` | Requester self-withdrawal (`reject`) blocked by engine floor; `reject` reason min-length disagrees (10 chars in contract/UI vs 1 char in engine/server) |
| `SYS-21` | **Low** | Consistency / Wave 8 | `@agentrail/workflow` | Remaining Wave 8 additive contract fields not yet wired (`run.created.limits`, `rule: "triage"`, `answer.question`, `*.resume`) |
| `SYS-22` | **Low** | Consistency / Server | `@agentrail/server` | `ApprovalView` double-counts decisions with `group === undefined`, ignores `expiresAt`, and treats `respond` as blocking |

---

## 5. Detailed Findings

### `SYS-01` (High) — Docker verifier sandboxes run as `root` without `--cap-drop=ALL` or `--security-opt=no-new-privileges`

- **Where:** `packages/verify/src/evaluators.ts:199-206`, `packages/sandbox/src/docker.ts:162-172`, `packages/verifier/src/workspace.ts:266-279` (and similarly `packages/cli/src/up-docker-gateway.ts:73-78` omits `untrusted: true` / default `pids` on agent Docker sandboxes).
- **What's wrong:** `buildVerifier` constructs a custom `sandboxProvider` via `createDockerProvider({ image: DEFAULT_VERIFIER_IMAGE, containerNamePrefix })` without passing `untrusted: true` (overriding `createVerifierProvider`'s own default provider at `workspace.ts:270-274`, which *does* set `untrusted: true`). In `packages/sandbox/src/docker.ts:162-166`, `--user 65534:65534` and `--env HOME=/tmp` are added only when `options.untrusted` is true, and `--cap-drop=ALL --security-opt=no-new-privileges` are added only when `options.untrusted || allowlist` is true. Because verifier sandboxes use `network: { mode: "deny-all" }` (`allowlist === false`), every Docker verifier container runs as `root` with full default Linux capabilities and no `no-new-privileges` (`workspace.ts` still supplies `--pids-limit 512` via `spec.resources.pids`). Passing a custom `sandboxProvider` also skips stale-container reaping at `packages/verifier/src/workspace.ts:279`. (For agent Docker sandboxes, `allowlist === true` adds `--cap-drop=ALL` and `no-new-privileges`, but omitting `untrusted` leaves the image's default user and no default `--pids-limit` when `init-templates.ts` omits `pids`.)
- **Why it matters:** Verifier containers execute untrusted PR code (`tests`, build scripts, repo commands). Running them as `root` with default capabilities and without `no-new-privileges` weakens the primary container isolation boundary (ADR-0011).
- **Repro:** `packages/verify/test/review/p1-r2c-verifier.test.ts` (`[SYS-01]`).
- **Suggested fix:** Pass `untrusted: true` in `packages/verify/src/evaluators.ts:201` (or omit `sandboxProvider` and let `createVerifierProvider` create its hardened default provider with `namePrefix`). Also ensure Docker agent sandboxes in `packages/cli/src/up-docker-gateway.ts` always apply a default `--pids-limit` (and non-root user where compatible with runner images).

### `SYS-02` (High) — Workflow engine drops approval policy `channels`, `decisions`, `order: "sequential"`, and `require` rules on `decide`

- **Where:** `packages/workflow/src/decide.ts:1325-1361`, `packages/approvals/src/policies.ts:55-66, 390-426`, `packages/workflow/templates/dev.issue-to-pr.yaml:138-142`.
- **What's wrong:** When handling a `decide` action, `decideApproval` builds `ApprovalState.opened` solely from the folded `ApprovalRecord` (`quorum`, `excluded`, `expiresAt`), omitting `policy.channels`, `policy.decisions`, `policy.order`, and `policy.exclude` that `packages/approvals/src/policies.ts` reads from `DetailedApprovalOpened`. Additionally, `policy.require` (`view_artifact`, `reason`) declared on `review_high` in `dev.issue-to-pr.yaml:141` is never checked in either `decide.ts` or `approvals/src/policies.ts`.
- **Why it matters:** `review_high` specifies `channels: [web]` specifically so high-risk changes cannot be rubber-stamped via GitHub PR reviews (§2.3). Because `channels` is dropped, `up-reviews.ts` (which passes `{ channel: "github_review" }`) satisfies `review_high` approvals! Multi-stage `order: "sequential"` policies (e.g. code owner before security) also accept approvals in any order, and policies restricting `decisions` accept disallowed decision kinds.
- **Repro:** `packages/workflow/test/review/p1-r2c-approvals.test.ts` (`[SYS-02]`).
- **Suggested fix:** Look up `const policy = m.config.approvals[approval.policy]` in `decideApproval` and pass `channels`, `decisions`, `order`, and `exclude` into `state.opened` (or add them to `ApprovalDecisionInput` / `ApprovalState` in `packages/workflow/src/contract.ts`), and enforce `policy.require?.reason` on `approve` (at least 10 chars or non-blank as specified).

### `SYS-03` (High) — Standalone `kind: "gate"` workflow stages deadlock permanently with `pass.artifactHash = ""`

- **Where:** `packages/workflow/src/state.ts:283-289`, `packages/workflow/src/scheduler.ts:435-436`.
- **What's wrong:** When `run.status_changed` transitions to `verifying`, `foldRun` finds the change to verify via:
  ```ts
  const change = Object.values(s.artifacts).find(
    (a) => a.type === "git/change" && a.stage.id === p.stage?.id,
  );
  ```
  For a standalone `kind: "gate"` stage (e.g., `id: verify` following `id: implement`), the `git/change` artifact was produced by `"implement"`, not `"verify"`. Thus `change` is `undefined`, `pass.artifactHash` is stored as `""`, and `scheduler.ts:435` calls `gitChangeOf(v, "")` → `undefined` → `startPass` returns `false` on every tick forever.
- **Why it matters:** Any workflow using a standalone `kind: "gate"` stage (supported by `stage.schema.json` and `decide.ts:503-513`) permanently stalls in `verifying` with no error or timeout.
- **Repro:** `packages/workflow/test/review/p1-r2c-workflow.test.ts` (`[SYS-03]`).
- **Suggested fix:** In `packages/workflow/src/state.ts:283-289`, fall back to `currentChange(s)` when no `git/change` matches `p.stage.id`: `const change = Object.values(s.artifacts).find(...) ?? currentChange(s);`.

### `SYS-04` (High) — `github.open_pull_request` recovery (`findByHead`) can bind a run to a closed PR or a PR targeting another base branch

- **Where:** `packages/effectors/src/pulls.ts:48-64, 105-107` (and `markReady` at `224-246`).
- **What's wrong:** `openPull` calls `findByHead(context, head)` before `POST /pulls`. `findByHead` queries `GET /pulls?state=all&head=<owner>:<ref>` and selects:
  ```ts
  matches.find((pull) => hasMarker(pull, context)) ??
  matches.find((pull) => pull.state === "open") ??
  matches[0];
  ```
  If a previously **closed** PR exists on that head branch (even without the factory marker and at an older commit SHA), `matches[0]` matches it and `openPull` immediately returns it as `{ ok: true }` without opening a new PR. Furthermore, `findByHead` never verifies `pull.base.ref === base`, so an existing PR targeting a different base branch is also adopted.
- **Why it matters:** Binding a run to a closed PR breaks review polling (`up-reviews.ts`), check-run association, and merge; adopting a wrong-base PR attaches the run's approval workflow to the wrong target branch.
- **Repro:** `packages/effectors/test/review/p1-r2c-pulls.test.ts` (`[SYS-04]`).
- **Suggested fix:** In `openPull`, restrict `findByHead` to open PRs matching both `head` and `base` (`pull.state === "open"` and `pull.base.ref === base`), reserving `state: "all"` marker lookup strictly for idempotent recovery of the *same* `idempotencyKey` marker (and even then rejecting closed PRs if the current run requires an open PR). In `markReady`, verify `pull.headSha === change.git.headSha` when `change` is present.

### `SYS-05` (Medium) — Dev loopback `keySwapForwarder` injects the real `sfrun_` run token on unauthenticated requests

- **Where:** `packages/cli/src/up-sandboxes.ts:93-118` (contrast with `go/factory-net/internal/gateway/gateway.go:61`).
- **What's wrong:** `keySwapForwarder` extracts `x-api-key` and `Authorization: Bearer <token>` into `keys`, then checks `if (keys.some((k) => k !== MODEL_PROXY_PLACEHOLDER_KEY)) return 401`. When a request sends *neither* header (or a non-Bearer `Authorization` header), `keys` is `[]`, `keys.some(...)` evaluates to `false`, and lines 117–118 unconditionally attach `x-api-key: <real sfrun_ token>` and `authorization: Bearer <real sfrun_ token>` to the upstream request.
- **Why it matters:** Unlike the Go gateway (`len(key)+len(auth) == 0` → 403), any local process — or a browser-initiated simple/CORS-less POST to `127.0.0.1:<ephemeral>` — can consume the run's model budget without even presenting the placeholder key.
- **Repro:** `packages/cli/test/review/p1-r2c-credentials.test.ts` (`[SYS-05]`).
- **Suggested fix:** Change the check to `if (keys.length === 0 || keys.some((k) => k !== MODEL_PROXY_PLACEHOLDER_KEY)) return 401`, and reject requests whose `Host` is not `127.0.0.1:<port>` or `localhost:<port>`.

### `SYS-06` (Medium) — Git-proxy credential callback hardcodes +30 min expiry for cached GitHub installation tokens

- **Where:** `packages/cli/src/up-agents.ts:512-515`, `packages/github/src/auth.ts:35`, `packages/net/src/git-proxy.ts:108-112`.
- **What's wrong:** `appTokenProvider` caches a 1-hour GitHub installation token until 60 seconds before expiry, so `getToken()` can return a token with only 61 seconds of lifetime left. `up-agents.ts:515` ignores the real expiry and always passes `expiresAt: now() + 30 * 60_000` to `agent-stage` → `gitProxy.openSession({ credentialExpiry })`.
- **Why it matters:** `packages/net/src/git-proxy.ts:108-112` schedules proactive credential refresh relative to `credentialExpiry`. A token with 2 minutes left will not be refreshed for ~25 minutes, causing agent pushes during long attempts to fail with upstream 401 errors.
- **Repro:** `packages/cli/test/review/p1-r2c-credentials.test.ts` (`[SYS-06]`).
- **Suggested fix:** Expose `expiresAt` on `TokenProvider` (or a `getTokenWithExpiry()` method on `appTokenProvider`) and pass the actual token expiry to `gitCredential`.

### `SYS-07` (Medium) — `rerun_gate` without a gate name ("Re-run all gates") never bypasses the gate cache

- **Where:** `packages/workflow/src/coordinator.ts:235-238`, `packages/workflow/src/scheduler.ts:441-452`, `packages/verify/src/gate-runner.ts:95-110`.
- **What's wrong:** `gate-runner.ts:rerunCache` explicitly handles `rerun: []` as "bypass cache for all gates" (`rerun.length === 0 || rerun.includes(g.name)`). However, `coordinator.ts:235` checks `if (action.kind === "rerun_gate" && action.gate !== undefined)`, so `{ kind: "rerun_gate" }` (with `gate: undefined`) never calls `options.scheduler?.rerun(after.lastPassId, [])`. The next pass runs with `rerun: undefined` and returns cached results.
- **Why it matters:** Clicking "Re-run all gates" in the UI or sending `{ kind: "rerun_gate" }` via API does not actually re-run cached gates (e.g., after a flaky external dependency or infra fix).
- **Repro:** `packages/workflow/test/review/p1-r2c-workflow.test.ts` (`[SYS-07]`).
- **Suggested fix:** Change `coordinator.ts:235-238` to `if (action.kind === "rerun_gate") { ... options.scheduler?.rerun(after.lastPassId, action.gate === undefined ? [] : [action.gate]); }`.

### `SYS-08` (Medium) — `resolve_gate` accepts nonexistent or unrun gate names

- **Where:** `packages/workflow/src/decide.ts:1709`.
- **What's wrong:** The guard reads:
  ```ts
  if (p.results[action.gate] !== undefined && p.results[action.gate]?.result !== "inconclusive")
    refuse("not_applicable", ...);
  ```
  When `p.results[action.gate]` is `undefined` (a bogus gate name or a gate that has not run), the condition is `false`, so `decide.ts` emits `gate.inconclusive_resolved` for a gate that was never inconclusive (or doesn't exist in the workflow).
- **Why it matters:** Pollutes the immutable audit log with resolutions for arbitrary gate names and violates the contract that `resolve_gate` settles an inconclusive gate.
- **Repro:** `packages/workflow/test/review/p1-r2c-workflow.test.ts` (`[SYS-08]`).
- **Suggested fix:** Change line 1709 to `if (p.results[action.gate]?.result !== "inconclusive")`.

### `SYS-09` (Medium) — Server `isRefusal` omits `"invalid_decision"`, turning a 409 `ActionRefusal` into HTTP 500 with no `code`

- **Where:** `packages/contracts/src/api.ts:83`, `packages/server/src/requests.ts:100-107`, `packages/server/src/app.ts:266`, `packages/workflow/src/decide.ts:1262-1269`, `packages/approvals/src/policies.ts:390-402`.
- **What's wrong:** `ActionRefusal` in `api.ts:83` defines `"invalid_decision"`, and the web app has `REFUSAL_TEXT.invalid_decision` (`apps/web/src/data/actions.ts:16`). However, `packages/server/src/requests.ts:100-107` omits `"invalid_decision"` from the `refusals` Set, so `app.ts:266` turns it into HTTP `500` with no `code`. Furthermore, `approvals/src/policies.ts:390-402` returns `not_eligible` instead of `invalid_decision` for disallowed decisions/channels, and `decide.ts:1262-1269` has no `invalid_decision` entry in `REFUSAL`.
- **Why it matters:** Clients see a 500 server error instead of an actionable 409 refusal whenever `invalid_decision` is returned.
- **Repro:** `packages/server/test/review/p1-r2c-server.test.ts` (`[SYS-09]`).
- **Suggested fix:** Add `"invalid_decision"` to `refusals` in `packages/server/src/requests.ts:100`, map disallowed decision/channel/edit in `approvals/src/policies.ts` and `decide.ts` to `"invalid_decision"`.

### `SYS-10` (Medium) — Verify-only server answers `200 []` on `GET /api/v0/work-items` and omits `health.capabilities`, misidentifying itself as an agent server

- **Where:** `packages/server/src/app.ts:166, 288-293`, `apps/web/src/data/http-client.ts:659-664`, `packages/contracts/src/api.ts:95-105`.
- **What's wrong:** `GET /api/v0/health` does not emit `capabilities` (Wave 8 contract), so the web app falls back to `probeCapabilities` (`http-client.ts:659`), which probes `GET /api/v0/work-items` expecting `404`/`501` on a verify-only server. However, `app.ts:288-293` unconditionally returns `200 []` on `GET /api/v0/work-items` even when `options.coordinator` is absent!
- **Why it matters:** On `factory up --verify`, the web app sets `AGENT_CAPABILITIES` (`decide: true`, `workItems: true`, `blobs: true`, all 8 run actions), showing active controls that fail with HTTP 501 when clicked.
- **Repro:** `packages/server/test/review/p1-r2c-server.test.ts` (`[SYS-10]`).
- **Suggested fix:** Return `501` on `GET /api/v0/work-items` when `!options.coordinator`, emit `capabilities: options.coordinator ? ["verify", "agents"] : ["verify"]` on `GET /api/v0/health`, and read `health.capabilities` in `apps/web/src/data/http-client.ts`.

### `SYS-11` (Medium) — Inbox offers `retry` on `blocked: gate_failed` agent runs (engine refuses it) and disables `answer` for the factory owner

- **Where:** `packages/server/src/projection.ts:959, 974, 995-999` vs `packages/workflow/src/decide.ts:1526-1536, 1565, 1608-1612`.
- **What's wrong:** Two Inbox/engine mismatches:
  1. `projection.ts:995-999` emits `{ id: "retry", label: "Retry" }` for every blocked agent run, including `blocked.reason === "gate_failed"`. `decide.ts:1608-1612` unconditionally refuses `retry` when `reason === "gate_failed"` ("Gate failures need guidance, a waiver or a rejection, not a retry.").
  2. `projection.ts:959, 974` disables the Inbox `answer` action whenever `!samePrincipal(question.owner, viewer)`. `decide.ts:1526-1536, 1565` (`requireSteerer`) allows `requester`, `initiator`, OR `identity.owner` (the factory owner).
- **Why it matters:** Inbox action metadata misleads clients into offering guaranteed-409 actions and hiding valid actions from the factory owner.
- **Repro:** `packages/server/test/review/p1-r2c-server.test.ts` (`[SYS-11]`).
- **Suggested fix:** On `blocked: gate_failed` agent runs, emit `{ id: "guide", label: "Guide" }` instead of `retry` (and keep `retry` for `gate_error` / other retryable blocks). On `question` items, enable `answer` whenever `viewer` matches `question.owner`, `run.summary.initiator`, or `options.owner`.

### `SYS-12` (Medium) — Engine emits schema-invalid `run.input_requested` when an agent supplies `< 2` (or blank) `options`, crashing the transaction

- **Where:** `packages/workflow/src/decide.ts:817-824`, `schemas/v1beta1/events.schema.json:1577-1583`, `packages/workflow/src/domain.ts:132`, `packages/core/src/engine.ts:90-91`.
- **What's wrong:** `events.schema.json` requires `run.input_requested.options` to have `minItems: 2` and each item `minLength: 1`. `decide.ts:823` only omits `options` when `options.length === 0`. If an agent asks a question with 1 option (e.g. `["yes"]`) or a whitespace/empty option, `domain.accepts` rejects the emitted event and `core/engine.ts:91` throws `TypeError("Domain emitted invalid event")`.
- **Why it matters:** An unhandled `TypeError` rolls back the worker's `agent_outcome` transaction, leaving the lease unreleased and wedging the run until lease expiry / repeated retry failure.
- **Repro:** `packages/workflow/test/review/p1-r2c-workflow.test.ts` (`[SYS-12]`).
- **Suggested fix:** Filter `options` to trimmed non-empty strings in `ask()` and omit `options` whenever fewer than 2 valid options remain.

### `SYS-13` (Medium) — Agent stage transcripts are dropped by the workflow engine and never exposed on `RunDetailResponse.transcripts` or `/api/v0/blobs/:hash`

- **Where:** `packages/agent-stage/src/executor.ts` (uploads transcript blob), `packages/workflow/src/decide.ts:832-952` (`onOutcome`), `packages/server/src/projection.ts:701-715, 1081-1099`, `packages/contracts/src/api.ts:133`, `apps/web/src/screens/run/TraceTab.tsx:109-124`.
- **What's wrong:** `agent-stage` uploads every attempt's JSONL transcript to `BlobStore` and returns `outcome.transcript`, and `OutcomeBody` includes `transcript?: EvidenceRef`. However, `onOutcome` in `decide.ts` completely ignores `o.transcript` — it is never recorded in `stage.completed` or `artifact.recorded`. Consequently, `projection.ts` never adds the transcript hash to `blobReferences` and never populates `RunDetailResponse.transcripts`, so `/api/v0/blobs/:hash` returns 404 and the web app's Trace tab can never show an agent transcript.
- **Why it matters:** Operators cannot inspect what the agent did on a run from the Trace tab or API, even though the transcript is already redacted and written to `BlobStore`.
- **Repro:** `packages/workflow/test/review/p1-r2c-workflow.test.ts` (`[SYS-13]`).
- **Suggested fix:** Record `transcript` (via `stage.completed` or `artifact.recorded` with a dedicated transcript type) in `decide.ts`, register its hash in `projection.ts`'s `blobReferences`, populate `RunDetailResponse.transcripts`, and read `res.transcripts` in `apps/web/src/data/contract-map.ts`.

### `SYS-14` (Medium) — Plan review line comments (`comments[]`) are flattened and dropped from `approval.decided` and `ApprovalView`

- **Where:** `packages/workflow/src/decide.ts:1294-1301, 1365-1373`, `packages/server/src/projection.ts:470-476`, `apps/web/src/screens/PlanReviewScreen.tsx:181-202`.
- **What's wrong:** `PlanReviewScreen` attaches anchored `comments: PlanComment[]` to `request_changes`, and `requests.ts:57-61` validates them. `decide.ts:1294-1301` flattens them into plain text `comment` and never emits `comments` on `approval.decided` (even though Wave 8 added `approval.decided.comments` to `events.schema.json`). `projection.ts:470-476` also never copies `p.comments` onto `ApprovalView.decisions[].comments`.
- **Why it matters:** When a revised plan returns, `PlanReviewScreen.tsx:191` renders `f.comments` to show line-anchored feedback from v1; because `comments` is dropped, structured line comments never round-trip.
- **Repro:** `packages/workflow/test/review/p1-r2c-workflow.test.ts` (`[SYS-14]`).
- **Suggested fix:** Emit `comments` on `approval.decided` in `decide.ts:1365-1373` (preserving `quote` ≤ 500 chars and `text` ≤ 4000 chars per schema) and copy `p.comments` into `ApprovalView.decisions` in `projection.ts:470-476`.

### `SYS-15` (Medium) — Evidence card `gateSummary` disagrees between GitHub check runs (`@agentrail/verify`) and the web app (`@agentrail/server`)

- **Where:** `packages/verify/src/card.ts:175-198` (`summaryOfRows`) vs `packages/server/src/projection.ts:149-169` (`summarizeGates`).
- **What's wrong:** For the exact same `GateRow[]`:
  - `card.ts:187` skips `shadow` gates (`if (row.enforcement === "shadow") continue;`), whereas `projection.ts:155-163` counts `shadow` gates in `total`, `passed`, and `advisory`.
  - `card.ts:189` counts not-run gates (`state: "pending"`, `summary: "Not run"`) in `pending`, whereas `projection.ts:157` excludes `notRun` gates from `pending`.
- **Why it matters:** Reviewers see different `passed/total` and `pending` counts on the GitHub check run vs the web app for the same evidence card.
- **Repro:** `packages/server/test/review/p1-r2c-server.test.ts` (`[SYS-15]`).
- **Suggested fix:** Share one `summarizeGates` / `summaryOfRows` implementation (just as `projection.ts` already imports `readinessOf` from `verify/src/card.ts`), skipping `shadow` gates consistently and aligning `notRun` handling.

### `SYS-16` (Medium) — Live engine never passes `autonomy` to `approvals.open`, and `simulate` uses `simpleApprovalPolicies`/`simpleBudgetPolicy`

- **Where:** `packages/workflow/src/decide.ts:1140-1159`, `packages/approvals/src/policies.ts:299`, `packages/workflow/src/simulate.ts:106-109`, `packages/cli/src/simulate.ts:295-304`.
- **What's wrong:** `decide.ts:1140-1150` calls `m.deps.approvals.open(...)` without passing `autonomy`, even though `contract.ts` defines `ApprovalOpenInput.autonomy`, `decide.ts:1159` reads `m.config.definition.spec.autonomy?.mode`, and `approvals/src/policies.ts:299` requires `input.autonomy?.mode === "auto"` to set `autoApprove: true`. Separately, `workflow/src/simulate.ts:106-109` hardcodes `simpleApprovalPolicies()` and `simpleBudgetPolicy()` instead of `@agentrail/approvals` and `@agentrail/budgets`, and `cli/src/simulate.ts:295-304` does not pass real `approvalPolicies()`.
- **Why it matters:** Earned auto-approval can never activate in live runs, and `factory simulate` diverges from the live engine on CODEOWNERS, teams, CEL policies, multi-group quorums, sequential ordering, channels, and budget math.
- **Repro:** `packages/workflow/test/review/p1-r2c-approvals.test.ts` (`[SYS-16]`).
- **Suggested fix:** Pass `autonomy: { mode, scope, work: { risk, class } }` in `decide.ts:1140-1150` when `spec.autonomy` is set, and inject `@agentrail/approvals` (`approvalPolicies()`) and `@agentrail/budgets` (`budgetPolicy()`) from `packages/cli/src/simulate.ts` (and accept optional `approvals`/`budget` in `simulate()`).

### `SYS-17` (Medium) — `github.revert` ignores `params.pullRequest` (emitted by `decide.ts`) and omits `params.reason` from the revert PR body

- **Where:** `packages/workflow/src/decide.ts:1748`, `packages/effectors/src/pulls.ts:174-189, 248-282`.
- **What's wrong:** When a user triggers `revert`, `decide.ts:1748` emits `params: { reason: action.reason.trim(), pullRequest: fx.result }`. However, `pulls.ts:176` (`resolvePullNumber`) only inspects `params.number`, falling back to `findByHead` via `change` (which can fail if the branch was deleted or match an earlier closed PR per `SYS-04`). In addition, `pulls.ts:272` hardcodes `body: Reverts #${original.value.number}.\n\n${context.marker}`, discarding the written `params.reason` the user was required to enter.
- **Why it matters:** Reverting a merged PR fails when `change` cannot be resolved by head branch (or picks the wrong PR) and loses the operator's audit reason on GitHub.
- **Repro:** `packages/effectors/test/review/p1-r2c-pulls.test.ts` (`[SYS-17]`).
- **Suggested fix:** Emit `number` in `decide.ts:1748` (and/or accept `params.pullRequest?.number` in `pulls.ts:resolvePullNumber`), and include a sanitized `params.reason` in the revert PR body.

### Low Findings

- **`SYS-18` (Low — Security / Blobs):** `packages/agent-stage/src/resume-state.ts:78-121` archives raw harness session files into `BlobStore` without running `guard.redact`, and `secrets.ts:60-66` only redacts explicitly registered strings rather than `CREDENTIAL_SHAPES`. Mitigated at the HTTP boundary because `packages/server/src/projection.ts:701-706` never adds `harness/resume` to `blobReferences`, so `/api/v0/blobs/:hash` returns 404. Still recommended to scrub `guard.redact` + `CREDENTIAL_SHAPES` before persisting resume archives on disk.
- **`SYS-19` (Low — Artifact Integrity / Base Drift & Merge Queue):** `packages/effectors/src/merge.ts:44-63` verifies `pull.headSha === headSha` and `baseRefName === branch(baseRef)`, but does not verify `baseRefOid === change.git.baseSha` (relying on GitHub branch protection or a merge queue to prevent merging onto a moved base tip). Additionally, merge-queue enqueue (`merge.ts:75-93`, `decide.ts:1412-1425`) marks the run `succeeded` immediately upon enqueue before the merge completes (also tracked in Wave 7 open items).
- **`SYS-20` (Low — Decision Consistency):** `packages/approvals/src/policies.ts:377` explicitly permits requester self-withdrawal (`reject`), but `packages/workflow/src/decide.ts:1317-1324` refuses the requester with `separation_of_duties` before calling `approvals.decide`. Also, `api.ts:84` and `apps/web/src/model/decisions.ts:107` require ≥10 characters for `reject`, whereas `decide.ts:1302` and `requests.ts:56` accept any 1-char non-blank string.
- **`SYS-21` (Low — Wave 8 Additive Contract Fields Pending Wiring):** Several additive fields introduced in commit `c91869b` are not yet wired in producers/projections: `run.created.limits` & `RunDetailResponse.limits` (`decide.ts:1821-1828`, `projection.ts:739, 1081-1099`), `run.risk_classified.rule: "triage"` (`cel.ts:245` emits `"default"` when triage floor raises the tier), `AgentStageRequest.answer.question` (`state.ts:441`, `scheduler.ts:266`), and `stage.completed.resume` / `run.input_requested.resume` (`decide.ts:686-702` still emits `artifact.recorded` of type `harness/resume`).
- **`SYS-22` (Low — Server `ApprovalView` Edge Cases):** In `packages/server/src/agent-views.ts:40`, an approving decision with `group === undefined` is counted toward every quorum group the actor is eligible in (potentially over-reporting progress on multi-group quorums); `approvalView` does not check `expiresAt` against wall-clock time; and `hasDecision` (`agent-views.ts:28-30`) treats `respond` decisions as blocking subsequent decisions, unlike `approvals/src/policies.ts:395-397`.

---

## 6. What Could Not Be Checked

- **Live model runs and real GitHub App / forge calls** (disallowed by review rules): live Claude Code / Codex CLI execution, real GitHub App manifest conversion, real GitHub merge queue end-to-end transitions, and real OTLP collector ingestion were not executed.
- **Live Docker daemon container inspection (`docker inspect`) and network egress probing:** No Docker containers were started during this review (the red-team Docker suite runs separately); container hardening (`SYS-01`) and gateway secret handling were verified statically and via a deterministic `docker` CLI shim.
- **Linux / rootless Docker and SSH sandbox hosts:** Reviewed statically (`packages/sandbox/src/{docker.ts,ssh.ts,gateway.ts}`); no remote SSH host or Linux rootless Docker environment was tested live.
- **Built web app in a live browser:** Traced end-to-end through React screen components, `http-client.ts`, `contract-map.ts`, `actions.ts`, and `decisions.ts`, rather than driving a live browser instance.
