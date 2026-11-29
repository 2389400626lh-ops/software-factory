# Software factory: architecture and build plan

**Status:** proposal for review · **Date:** 2026-11-21 · **Revision 3:** 2026-11-24, after Phase 0 · **Revision 4:** 2026-11-25 · **Revision 5:** 2026-11-29, post-Phase-2 audit

**Revision 5** (2026-11-29, audit after Phase 2 Wave 5 / PR #23) reconciles the plan with what Phases 0–2 actually built, records what was deferred or missed, and adds a pre-Phase-3 stabilization and live-validation gate in [docs/phase-3/plan.md](phase-3/plan.md):

- **Zero live runs yet:** Phases 0, 1 and 2 are code-complete on recorded/synthetic fixtures and fakes (PRs #1–#22 merged; PR #23 ready to merge), but **no live agent, forge, tailnet, OAuth, Slack, Linear, Sentry, PagerDuty, or Apple Developer signing check has run**. Phase 3 Wave 0 gates on completing those live checks and closing open OSS/release blockers before starting multi-tenant hosted work.
- **Team policy (§3.3):** lives on the coordinator as versioned events (`team_policy.set`) edited by admins; each run pins the version it was compiled under (ADR-0019).
- **Peer sync & coordinator authority (§5.9):** Phase 2 has **one coordinator per team**, its only writer, with restart recovery and read-only trusted replicas for maintainers/admins; workers report through a fenced RPC (`WorkerService`) rather than writing their own event streams (ADR-0013, ADR-0014, ADR-0018). `factory coordinator promote`, standby handoff/recovery, safe backup restores and the HTTPS worker data plane move to **Phase 3**. The webhook relay reads deliveries in plaintext in Phase 2 (ADR-0017); encrypted / customer-ingress relay moves to **Phase 3**.
- **Previews & joining (§5.10, §8):** Phase 2 delivers live previews during an attempt's lease and joining via live event streaming + guidance turns. **Take control / release** and **on-demand review previews** move to **Phase 3** (ADR-0020).
- **Omitted Phase 1/2 items carried into Phase 3:** `factory relay serve` CLI wiring (library exists in `packages/relay`, not exposed in `packages/cli`), Mac app team-mode/auth support and Apple signing/notarization/license audit (Milestone 1c), GitHub issue/PR comment commands (§8), Gemini CLI harness, TypeScript SDK, remaining Factory MCP tools (`ask`, `propose_action`, `resources.request`, off-host route), restricted artifacts/context & tombstoning (`artifact.tombstoned`), `factory apply` / `factory pack` / `factory.lock` / `factory gate resolve`, and the first cloud microVM provider (E2B or Vercel Sandbox).
- **Technical debt & scaling carry-over into Phase 3 Wave 1:** 102 cross-package relative (`../../`) imports bypassing workspace `package.json` dependencies (including 5 undeclared CLI dependencies), monolith decomposition (`decide.ts` 5.9k lines, `dispatch.ts` 4.3k lines, `executor.ts` 2.0k lines, `up-agents.ts` 1.8k lines), splitting the single-row ledger projection (`packages/ledger/src/projection.ts`) and populating `humanReviewMs`, moving `packages/server/src/projection.ts` into core projections (removing full-log startup validation & polling), unifying `TEAM_API_ROUTES` into `API_ROUTES`, freezing `v1beta1`, and cleaning up unused contract exports/schema fields.

**Revision 3** records what Phase 0 decided and corrected. The decisions live in [`docs/decisions/`](decisions/) and the summary in the [Phase 0 report](phase-0/report.md). Where an older sketch below disagrees, these win:

- **Harness (§5.4):** a thin exec driver for Claude Code and Codex in Phase 1 (ADR-0001); Rivet deferred. Isolation takes a run-owned config dir, strict MCP config and a throwaway `HOME` together, because no single flag isolates Claude Code (ADR-0002). Both are provisional until the Phase 1 live checks.
- **Credentials (§5.6):** the broker is ours; agentgateway's token service is enterprise-only (ADR-0006). Revocation is immediate where an upstream validates tokens online, otherwise bounded by a capped token lifetime. `run.start` carries the required scopes per upstream. Model output with no usage report is charged at the reserved worst case.
- **Resources (§5.7):** the git catalog is the default backend; self-hosted ARR is optional (ADR-0003).
- **Networking (§5.9):** plain HTTP inside the tailnet, since WireGuard already encrypts and authenticates; Headscale needs tags from the pre-auth key and at least one relay (ADR-0005).
- **Stack (§5.11):** see the updated Runtime and Policy rows.
- **CEL is strict, so the YAML sketches follow it:** no mixing of int and double (`1.0 + params.min_effect`, `/ 2.0`); `loop` is a reserved word, so a loop stage is read by its stage id (`search.best`); strings compare alphabetically, so name the levels (`confidence in ['medium', 'high']`). Artifacts that expressions read declare a `schema`, and the work item's risk field is `work.riskTier`.


**Revision 4** (2026-11-25, owner request) adds:

- **A Mac app (§5.10, Milestone 1c).** A native macOS shell around the same web UI: menu-bar presence with the "Needs you" count, native notifications, a managed `factory up` that starts at login, Keychain for credentials, deep links, and a signed, notarized, auto-updating build. One UI codebase; the shell is chosen by a spike (ADR-0010). The §7.2 "avoid" row is about T3 Code's desktop code, not about having a desktop app.
- **Ideas from LightSprint (§8).** Plan review before code, a plain readiness headline on the evidence card, one-click revert, a cost estimate before a run (Milestone 1b); preview environments per run and joining a running agent (Phase 2). Not adopted: an AI "merge readiness" score in place of gates.
- **Factory as code, at Warp parity (§3.3, §8).** Besides what §3.3 already plans: agents defined as Markdown files (settings in front matter, instructions in the body), editor completion from the published schemas, a "Factory config" check on PRs that touch `.factory/`, and a skill that lets coding agents author and validate the configuration.

**Revision 2** adds:

- §2.5 artifacts: storage, sharing and access
- §3.3 defining and configuring a factory
- §4.1 algorithm optimization, end to end
- §5.12 the self-improvement loop
- expanded sections on when gates run and what happens when they fail (§5.5), agents working on the same task (§5.8), and how our storage relates to native's (§5.9)

**Builds on:** last round's market research, [Software factories for small startups](../reports/Software%20factories%20for%20small%20startups.md), and six new research notes in [`research_notes/Software factory architecture plan/`](../research_notes/Software%20factory%20architecture%20plan/):

- `native_evaluation.md`
- `t3code_review.md`
- `warp_parity_baseline.md`
- `infra_sandbox_sync_workflow.md`
- `mcp_auth_skills_arr.md`
- `workflow_gates_and_ui.md`

Those notes carry the full citations. This plan cites the sources its decisions rest on. **Effort and duration figures are our estimates, not sourced numbers.**

---

## 0. Summary

**What we build.** An open, local-first software factory. The same code runs in three places:

- as one process on a solo developer's laptop
- across a small team's peer machines over a VPN
- as a hosted multi-tenant service

The pieces:

- A **coordinator** owns the work queue, the event log and policy.
- **Workers** run wherever the compute is (a laptop, any VM, any sandbox provider). They connect out to the coordinator and run agents inside sandboxes.
- **Workflows** are declarative files in the repo. Work moves through stages, and each stage produces a typed artifact.
- An artifact must clear verification gates, and a human approval tied to that exact artifact where policy requires one. Only then does a separate **effector** apply it.

**The opinion in one line:** agents propose, gates verify, people approve results rather than individual actions, effectors apply, and the ledger decides when a kind of task has earned more autonomy.

### Key decisions

| Area | Decision | Why | Main cost |
|---|---|---|---|
| Control plane | Open source. The same code runs on a laptop, on peers, and hosted. A coordinator plus workers that pull jobs | Warp's control plane is closed and hosted only: "Warp hosts the control plane" ([Warp self-hosting](https://docs.warp.dev/factories/self-hosting/)) | We support both hosted and local installs |
| Workflow execution | Our own deterministic interpreter over an append-only event log, with a transactional outbox and timers. No external workflow engine in v1 | Workflows are data, not code. The event log is needed anyway for audit, sync, replay and the ledger | We own durable-execution correctness. Steps are coarse and side effects are idempotent, which keeps that manageable |
| Storage | SQLite locally, Postgres hosted; artifacts in a content-addressed blob store | Laptop install with no dependencies; standard hosted operations | Two SQL dialects to test |
| Peer sync | Each node writes only its own event stream. A configured coordinator with a fencing epoch. No multi-master database | Offline laptops keep working, with no split-brain | Approvals wait while the coordinator is down |
| Network | Outbound HTTPS by default, using Tailscale when it's already present. Embedded `tsnet` as an opt-in. A hosted relay for incoming webhooks | A VPN is never required, and it works behind any NAT | Two code paths for identity |
| Execution | Workers that pull jobs, plus a `SandboxProvider` interface with capability flags. `devcontainer.json` describes the environment | Bring your own sandbox or VM from any provider; move between local and cloud by changing routing | The shared core is lowest common denominator, so missing capabilities need fallbacks |
| Agent harness | Our `HarnessDriver` interface, modeled on T3 Code's capability matrix. Inside the box: Rivet Sandbox Agent or a thin exec driver, decided by a spike | Churn in agent tools stays behind one seam | A spike is needed before choosing |
| Trust | Agent sandboxes hold no write credentials. Gates run in a fresh verifier sandbox. Approvals are tied to the artifact hash. Network egress is denied by default | Microsoft's "Rule of Two" ([Microsoft](https://microsoft.com/en-us/security/blog/2026/06/05/securing-ci-cd-in-agentic-world-claude-code-github-action-case)); we assume prompt injection will happen | More moving parts |
| MCP | A gateway and a credential broker outside the sandbox. Tokens scoped to each run. The visible tool list is filtered per task | Headless harnesses can't run OAuth ([Claude Code MCP docs](https://code.claude.com/docs/en/mcp)); least privilege | We build the broker |
| Resources | ARR is the registry of record for task profiles. Resources are resolved per task in the control plane, with a content-addressed mirror | Each task gets only what it needs, and runs are reproducible | ARR is young and heavy to self-host |
| Context | Our own team-context service, borrowing native's design | native's team features are closed and hosted only | We build it |
| UI | Web app that opens on an inbox. Slack and mobile for low-risk approvals | "What needs me?" is the main question users bring | Little; it reuses components from elsewhere in the plan |

### What ships first

Phase 1 is a solo factory for one workflow on one machine:

GitHub issue → Claude Code or Codex in a sandbox → gates → approval → PR

Inside Phase 1, the first thing to ship is **verify-only mode**: the gate engine, the evidence card and the run ledger, running as a required check on PRs opened by _any_ agent. This is the piece Warp lacks. Its gates are advisory, and its scorers are LLM judges run on a 10% sample of finished runs that never block anything ([Warp scorers](https://docs.warp.dev/factories/measure-and-improve/scorers/)). Verify-only mode is useful before our own orchestration exists, and everything later depends on it. See §9.

### Verdicts on the four things you named

- **Warp Factories** is the right feature baseline.
  - Match it on: config-as-code, breadth of triggers, the stage graph, and choosing the agent per stage.
  - Beat it on: enforced gates, the same product locally and hosted, bring-your-own compute with no platform fee, team-wide visibility of blocked work, and non-code work. See §8.
- **withnative/native** can't be our context or coordination layer.
  - The public code is a single-machine engine with one writer over stdio.
  - Its own docs make hosted Native "the canonical authority" for team mode.
  - Borrow its ideas; don't adopt, wrap or fork it. See §7.1.
- **pingdotgg/t3code** is the best open reference for driving many agent harnesses. But it's built for one owner chatting with agents: no users, no sandboxes, no gates, no workflow-level approvals.
  - Copy into our repo: its generated protocol clients.
  - Adapt: its provider interface, its test fixtures that replay recorded agent sessions, and its source-control abstractions.
  - Copy the design only: its orchestrator, MCP token and auth patterns.
  - Avoid: its desktop, mobile and relay layers. See §7.2.
- **AgenticResourceRegistry (ARR)** works as the authority for pinned per-task bundles, but not as-is.
  - It has no service accounts and sends MCP secrets to its server.
  - It has no policy mapping tasks to resources, and no offline mirror.
  - We call it from the control plane, never from inside the sandbox, and build those pieces around it. See §5.7 and §7.3.

---

## 1. Principles: the opinionated part

1. **The same software runs in all three places.** Only multi-tenancy, SSO/SCIM and hosted capacity are hosted-only.
2. **Agents never hold write credentials.** An agent stage can read and propose. Writes (push, merge, comment, apply, page someone) go through separate effectors, after gates and approvals. This is the "safe outputs" pattern of GitHub Agentic Workflows ([gh-aw](https://github.github.com/gh-aw/reference/safe-outputs/)), and Microsoft's Rule of Two: no step handles untrusted input, holds secrets _and_ changes state.
3. **Deterministic gates come first. LLM judges stay advisory until calibrated.**
   - Gates fail closed: a missing required check counts as a failure.
   - New gates start in shadow mode.
4. **Approve results, not individual actions.**
   - Unattended runs get no mid-run permission prompts; the sandbox is the permission boundary.
   - People approve artifacts, and the approval is tied to the artifact's hash. A new version clears the approval.
5. **Nothing waits invisibly.**
   - Every blocked or waiting state has an owner, a reason and a deadline.
   - Every inbound event is recorded with the reason it did or didn't match. Compare Warp, where an assignment without the label is "silently dropped" ([warp-factory-examples #12](https://github.com/warpdotdev/warp-factory-examples/blob/main/examples/12-github-assigned-issue/README.md)).
6. **Minimal context per task.** Tools, skills and context are resolved from a task profile. Never install everything.
7. **Autonomy is earned per kind of task, from our own ledger.** It can also be revoked automatically.
8. **The core knows nothing about any one kind of work.** Coding is the first domain pack, not the core.
9. **Config is code.**
   - It is versioned, validated offline, and applied atomically.
   - Each run is pinned to the config version it started with.
10. **Rent the parts that churn: harnesses, sandboxes, gateways and registries.** Each sits behind a narrow interface, because that layer changes monthly. Jules is shutting down, Roo Code was archived, and Gas Town "burned down" (see the prior report).

---

## 2. Core model

### 2.1 Objects

| Object | What it is | Software example | Non-code example |
|---|---|---|---|
| **WorkItem** | A unit of requested work, with source, requester, domain, class and risk tier | GitHub issue #482 | PagerDuty incident; "new onboarding flow" design request |
| **WorkflowTemplate** | Versioned, declarative stage graph for one kind of work item | `dev.issue-to-pr@v7` | `sre.investigate@v2` |
| **Stage** | One step. Kinds: `agent`, `gate`, `approval`, `effect`, `verify_live`, `spawn`, `wait`. Two control kinds wrap other stages: `fanout` (run N copies of a stage in parallel, then select) and `loop` (repeat a block until a condition is met or the budget runs out) | `implement` | `hypothesize` |
| **Artifact** | Typed, content-hashed output of a stage, rendered and compared by its domain pack | `git/pull_request` plus `evidence/bundle` | `sre/hypothesis_set`; `iac/plan` |
| **Gate** | A check on an artifact. Its kind, enforcement level and result are defined in §2.2 | `fail_to_pass` | `citations_resolve`; `opa` |
| **ApprovalPolicy** | Who decides, how many, separation of duties, timeouts. Tied to an artifact hash | CODEOWNERS, 1 approver, requester excluded | 2 of `platform`, plus Security for IAM changes |
| **Effector** | Deterministic job that applies an approved artifact using credentials the agent never had | `github.merge_pull_request` | `terraform.apply`; `runbook.exec` |
| **Run** | One execution of a template for a work item. Its state is derived from events | `r_8f2c` | — |
| **TaskProfile** | Maps a classified work item to the resources an agent gets: ARR bundle, tool allowlist, context budget | `bugfix-small` | `sre-readonly-k8s` |
| **Runner** | Sandbox profile: environment, resources, setup, egress, lifetime | `default` (devcontainer, 4 CPU / 8 GB) | `infra-tools` |
| **Pool** | Group of workers and providers that runs are routed to | `laptop`, `cloud` | `vpc-prod-readonly` |

### 2.2 Gates

Every gate has three properties: a **kind**, an **enforcement level** and a **result**. The model is distilled from GitHub required checks, Spacelift policies and Kubernetes admission ([workflow_gates_and_ui.md](../research_notes/Software%20factory%20architecture%20plan/workflow_gates_and_ui.md)).

**Kinds**

- `command`: a deterministic script, run in a verifier sandbox.
- `builtin.*`: a library of built-in checks. See §5.5.
- `policy`: a CEL expression, or Rego through `conftest`.
- `external_check`: a GitHub check run, Chromatic, Infracost and so on.
- `llm_judge`: a rubric, scored by a different model in a fresh context.

**Enforcement levels**

- `shadow`: record the result only.
- `advisory`: show the result. An advisory finding moves an auto-approval to human review, as Spacelift's `warn` disables autodeploy ([Spacelift policies](https://docs.spacelift.io/concepts/policy)).
- `soft_mandatory`: blocks, but can be overridden with a written justification.
- `hard_mandatory`: blocks.

**Results**

- `pass`.
- `fail`.
- `inconclusive`: goes to a human.
- `error`: treated as `fail` when the gate is mandatory.
- `waived`: overridden, and the override is recorded.

A gate timeout counts as a fail. A missing required gate counts as a fail.

### 2.3 Approvals

- **Who approves:**
  - a static list
  - a resolver: CODEOWNERS, team, on-call, service owner
  - a CEL policy
- **How many:** N approvers, a quorum per group, or sequential levels.
- **Separation of duties:** the requester, the person who started the run, the agent and the last pusher are excluded by default. This is the same as GitHub's own rules for Copilot's agent ([GitHub Docs](https://docs.github.com/en/copilot/concepts/agents/cloud-agent/risks-and-mitigations)).
- **Binding:** an approval is tied to `artifact.hash`. A new version strikes the approval out and re-runs the gates.
- **Decision types:** `approve`, `request_changes` (comments go back to the agent stage), `edit`, `reject`, `respond`.
- **Timeout ladder:** remind → escalate → expire with a declared outcome.
- **Channels:** web (all risk tiers), GitHub review, Slack/Teams cards and mobile push (low tier only, with identity and policy re-checked on the server). High-tier items link to the web form.

### 2.4 Run state machine

Status is a short state plus a machine-readable **reason**, as Linear and Devin do it. Status is derived from events, so an agent can't misreport it.

**Main path**

```
queued → provisioning → running → verifying → awaiting_approval → approved
       → applying → verifying_live → succeeded
```

**Side states**

- `awaiting_input`: the agent asked a question.
- `paused`: the sandbox was released while waiting.
- `stalled`: no heartbeat from the worker.
- `blocked`: one of the reasons below.
- `rolling_back`.

**Final states:** `succeeded`, `no_op`, `rejected`, `failed`, `expired`, `canceled`, `rolled_back`.

**Rules**

- Waiting on a human is always its own state, never hidden inside `running`.
- Every waiting state has a maximum age.
- Only an effector moves a run from `approved` to `applying`.
- `applying` can't be canceled (Spacelift's CONFIRMED semantics).
- Auto-approval goes `verifying → approved` and is sampled for audit.

**Blocked reasons.** Each has an owner shown in the Inbox.

- `gate_failed` (retries used up)
- `gate_error` (the gate's own infrastructure kept failing; owned by the workflow maintainer, not the requester)
- `needs_connection` (a required MCP grant is missing)
- `budget_exceeded`
- `no_capacity` (no worker matches the pool)
- `waiting_on_dependency` (another work item)
- `policy_denied`
- `conflict` (an overlapping path reservation)
- `outcome_unknown` (an effect whose outcome a lookup couldn't settle; a person retries or settles it; ADR-0018)

### 2.5 Artifacts: storage, sharing and access

Every stage hands off its work through artifacts, so they are the main thing a team shares.

**What an artifact is**

- A **manifest**, recorded as an event. It holds:
  - the type and schema version
  - the SHA-256 of the content
  - the run, stage and attempt that produced it
  - the hashes it was derived from
  - its size and a sensitivity label
- The **bytes**, in the blob store under that hash. Code is the exception: a `git/*` artifact points at a commit SHA on the run's branch, so its bytes live in git.
- **Immutable.** A change makes a new artifact with a new hash. Approvals and gate results bind to that hash.

**Who sees them**

- **Team-wide by default.** Anyone with at least viewer access to the project sees every run's artifacts, evidence and transcripts in the UI, at stable links by hash.
- **Restricted artifacts** are visible only to roles the project names, and never go into another project's context pack. An example is an SRE transcript containing production logs or customer data.
- **Secret scan on upload.** Sandboxes hold no credentials, but tool output can still contain secrets.

**How they move between machines**

- **Solo:** the local filesystem.
- **Peers:** manifests replicate to every peer with the event stream. Bytes are fetched the first time someone opens them, then cached. Pin a run to keep it available offline.
- **Hosted:** the tenant's bucket, or the customer's own.

**How later work reuses them**

- A later stage or run takes an artifact as input by its hash, and `derived_from` records the lineage. For example, an SRE investigation hands its `sre/hypothesis_set` to the `dev` run it spawns.
- Other agents **don't get artifacts in their context automatically.** The context pack gives them a short RunSummary within the profile's token budget, and they can fetch more with `context.get`.

**Retention** is set per artifact type. For example, transcripts might be kept for 90 days and evidence bundles indefinitely, for audit. Deleting the bytes leaves a tombstone, so the event history stays consistent.

---

## 3. The default workflow: `dev.issue-to-pr`

This is the one workflow a solo developer gets from `factory init`. It is opinionated, and every knob can be changed.

```mermaid
flowchart LR
  A["intake"] --> B["triage"]
  B -->|unclear| Q["awaiting_input"]
  Q --> B
  B --> C{"risk tier"}
  C -->|medium or high| D["plan + spec approval"]
  C -->|low| E["implement"]
  D --> E
  E --> F["verify gates"]
  F -->|fail, retries left| E
  F -->|fail, retries used| X["blocked: gate_failed"]
  F -->|pass| G["review approval"]
  G -->|changes requested| E
  G -->|approved| H["effect: open or merge PR"]
  H --> I["verify_live"]
  I --> J["ledger: outcome + 14-day revert watch"]
```

| Stage | Kind | Default behavior | Why this default |
|---|---|---|---|
| intake | — | GitHub issue labeled `factory`, or assigned to the bot. Admission check: requester has write access, bots ignored. Every event is logged with the reason it matched or didn't | Avoids silent drops and duplicate runs (both are Warp problems) |
| triage | agent (cheap model, read-only) | Classifies the task, sets the risk tier, checks for duplicates against open runs, asks one clarifying question if the ticket is too thin | Duplicates are 23% of rejected agent PRs (prior report) |
| plan | agent + approval | A short spec. A human approves it only for medium or high tier | Warp example 26's two-label gate, but driven by risk |
| implement | agent | Runs in a sandbox with the resources from its task profile. Pushes to `factory/<run>/*` through the git proxy | The agent can't push anywhere else |
| verify | gates | Run in a **fresh verifier sandbox**, cheapest first (§5.5): <ul><li>static checks: protected paths, diff cap, secret scan</li><li>tests</li><li>`fail_to_pass`: new tests fail on base and pass on head</li><li>required CI checks present and green</li><li>AI review from a different model, advisory, run only once the mandatory gates pass</li></ul>Failures are fed back to `implement`, at most 2 rounds | Stripe caps CI at two rounds before handing back to a human (prior report) |
| review | approval | CODEOWNERS resolver, 1 approver; requester and agent excluded; tied to the PR head SHA plus the evidence hash | Separation of duties |
| effect | effector | Marks the PR ready and merges with the GitHub App identity (or leaves the merge to a human if the repo requires it). Uses the merge queue if present | Only the effector holds write access |
| verify_live | gate | Post-merge CI and deploy health. On failure, opens a revert PR (which goes through review again) | Prepares for deploy work later |
| close | — | Ledger outcome: merged untouched / merged after edits / closed / reverted within 14 days | Gives the denominators the field lacks |

### 3.1 Files in the repo

```
.factory/
  factory.yaml               # intake, pools, routing, defaults, budgets
  workflows/dev.issue-to-pr.yaml
  gates/*.yaml               # reusable gate definitions
  rubrics/*.md               # LLM-judge rubrics
  profiles/*.yaml            # task profiles → ARR bundles + tool allowlists + context budget
  runners/*.yaml             # sandbox profiles (devcontainer ref, resources, egress, secrets bindings)
  policy/protected-paths.txt
factory.lock                 # pinned: template digests, ARR bundle digests, harness versions, action SHAs
```

Config changes apply atomically when they merge to the default branch, or through `factory apply`, and the last valid version is kept if a change fails to apply (Warp does the same). Runs keep the version they started with.

- `factory validate` runs **offline** against published JSON Schemas. Warp's validator has "deliberately no local fallback."
- `factory simulate --event payload.json` shows which intake rule would match, which profile and resources would be resolved, and what would run.

### 3.2 Sketch of the workflow file

```yaml
apiVersion: factory/v1beta1
kind: WorkflowTemplate
metadata: { name: dev.issue-to-pr, domain: software, version: 7 }
spec:
  defaults:
    permissions: read_only
    limits: { max_cost_usd: 15, max_minutes: 60, max_gate_retries: 2 }
  artifacts:
    change: { type: git/pull_request }
    evidence: { type: evidence/bundle }
  risk:
    classify:
      - {
          when: "change.paths.exists(p, p.startsWith('infra/') || p.startsWith('billing/'))",
          tier: high,
        }
      - { when: "change.lines_changed > 400", tier: medium }
    default: low
  stages:
    - { id: triage, kind: agent, profile: triage, outputs: [triage] }
    - { id: plan, kind: agent, when: "risk.tier != 'low'", outputs: [spec], approval: spec_review }
    - {
        id: implement,
        kind: agent,
        profile: "{{ triage.profile }}",
        outputs: [change, evidence],
        gates:
          [
            required_checks,
            tests,
            fail_to_pass,
            protected_paths,
            diff_limits,
            secret_scan,
            ai_review,
          ],
        on_gate_fail: { feedback_to: implement },
      }
    - { id: review, kind: approval, policy: "{{ risk.tier == 'high' ? 'two' : 'one' }}" }
    - { id: merge, kind: effect, effector: github.merge_pull_request }
    - { id: live, kind: verify_live, gates: [post_merge_ci] }
  gates:
    tests: { kind: command, run: "{{ runner.verify_commands.test }}", enforcement: hard_mandatory }
    fail_to_pass: { kind: builtin.fail_to_pass, enforcement: soft_mandatory }
    diff_limits:
      { kind: builtin.diff_limits, max_files: 20, max_lines: 600, enforcement: hard_mandatory }
    ai_review:
      { kind: llm_judge, rubric: rubrics/code.md, model: "openai/*", enforcement: advisory }
  approvals:
    one:
      {
        approvers: { resolver: codeowners },
        count: 1,
        exclude: [requester, agent, last_pusher],
        binds_to: change,
        timeout: { remind_every: 8h, escalate_after: 48h, expire_after: 7d },
      }
    two:
      {
        approvers: { resolver: codeowners },
        count: 2,
        exclude: [requester, agent, last_pusher],
        binds_to: change,
      }
  autonomy:
    scope: { tiers: [low], classes: [docs, deps, ci, test] }
    mode: approve # approve → shadow → auto (§5.5)
    promote_when: { min_runs: 30, human_agreement: ">=0.95", reverts_14d: 0 }
    demote_on: [revert, incident]
```

The numeric thresholds are suggested defaults, not sourced standards.

### 3.3 Defining and configuring a factory

**Getting started**

- `factory init` writes the files in §3.1 from what it detects in the repo, and creates the GitHub App.
- `factory init --verify-only` writes only the gates. This is for teams that just want verify-only mode (§5.5) on PRs from the agents they already use.

**Four layers.** Later layers override earlier ones, except where an earlier layer sets a floor.

| Layer | Where it lives | Typical contents |
|---|---|---|
| 1. Pack defaults | Installed with `factory pack add dev@1.3`, pinned in `factory.lock` *(Phase 3; built-in `dev.issue-to-pr` ships in Phase 1–2)* | Starter templates, gate kinds, artifact types, effectors |
| 2. Team policy | On the coordinator, as versioned events (`team_policy.set`) edited by admins; each run pins the version it was compiled under (ADR-0019) | **Floors** (for example, `secret_scan` is always `hard_mandatory`), allowed harnesses/providers/models/profiles, team-wide budgets, the never-auto list |
| 3. Repo config | `.factory/` | Workflows that `extends:` a pack template and override stages or gates by `id` |
| 4. Run parameters | Labels, the API or the UI form | Only the values a workflow declares in its `params` schema, such as the budget or pool |

A later layer can tighten a floor but never loosen it. `factory validate` rejects a repo config that tries.

```yaml
kind: WorkflowTemplate
metadata: { name: web.issue-to-pr, version: 3 }
extends: dev.issue-to-pr@7
spec:
  gates:
    tests: { run: "pnpm test --run" } # override one field
    visual: { kind: external_check, name: chromatic, enforcement: soft_mandatory } # add a gate
  stages:
    - { id: implement, gates: { add: [visual] } }
  approvals:
    one: { timeout: { expire_after: 3d } }
```

**The edit loop**

1. Edit the files, or edit in the UI. The UI opens a PR to `.factory/`; the directory is protected, so agents can't change it.
2. `factory validate` runs offline: schema checks, CEL type checks, and every reference resolved.
3. `factory plan` shows the diff of the _effective_ config, layer by layer.
4. `factory simulate --replay last:50` re-runs intake, classification and routing over the last 50 real events, and shows which would now be handled differently.
5. Merge. The change applies atomically. Runs already in flight keep the version they started with.

`factory explain <run>` shows which layer set each effective value for that run.

**Factory as code, compared with Warp** (Revision 4). Warp Factories define a factory as a file tree rooted at `factory.yaml`, with agents and automations as Markdown files (front matter plus a prompt body), atomic apply with a last-valid fallback, a config check on PRs, published schemas for editor completion, and a skill so a coding agent can edit the definition ([warp_parity_baseline.md](../research_notes/Software%20factory%20architecture%20plan/warp_parity_baseline.md)). We match each, offline:

- **Agents as Markdown:** `.factory/agents/<name>.md`, with the harness, model, profile and permissions in front matter and the instructions in the body. Agent stages refer to one by name. Validated like every other document (Milestone 1b, with the workflow interpreter).
- **Editor completion:** `factory init` writes the JSON Schemas into the repo and the editor mapping, so completion and validation work in VS Code and JetBrains with no network.
- **A "Factory config" check** on every PR that touches `.factory/`: `factory validate` plus `factory plan`'s diff of the effective configuration, posted as a check run.
- **Agent-authorable:** a skill (and, in Phase 2, factory MCP tools) that lets Claude Code or Codex edit `.factory/` and run `factory validate --json` until it passes.
- **Apply:** merging to the default branch applies the change atomically; an invalid configuration never applies, so the last valid one stays in force; runs keep the version they started with.

---

## 4. Beyond code: domain packs

The core understands WorkItems, stages, artifacts, gates, approvals and effectors. A **domain pack** contributes:

- **artifact types:** a schema, plus a renderer and a differ for the UI
- **gate kinds**
- **approver resolvers**
- **effectors**
- **intake sources**
- **starter templates**

Coding is the first pack. The others reuse the same workflow model with gates and approvals that fit their kind of work. The table below is distilled from current products ([workflow_gates_and_ui.md](../research_notes/Software%20factory%20architecture%20plan/workflow_gates_and_ui.md)).

| Pack | Work items → artifacts | Deterministic gates | LLM-judged (advisory by default) | Approvals and effectors |
|---|---|---|---|---|
| **dev** | Issues, CI failures, dependency bumps → `git/pull_request` + `evidence/bundle` | Build, tests, lint/types, `fail_to_pass`, diff cap, protected paths, secret/license scan, preview deploy | Independent AI review | CODEOWNERS; requester excluded. Effectors: open PR, merge |
| **perf** | Performance targets, regression alerts → `bench/spec`, `bench/result`, `git/pull_request` | Correctness against the baseline (differential tests, fuzzing); an A/A noise check; a statistical benchmark comparison on held-out inputs; guard metrics. See §4.1 | Review for suspicious patterns, such as special-casing the benchmark's inputs | The benchmark spec is approved before the search starts. Normal code review. Effectors: open PR, merge |
| **sre** | Alerts, incidents → `sre/hypothesis_set` with citations, `sre/mitigation_plan` | Every claim must cite a recorded query or log call (`citations_resolve`); dry-run; change calendar with emergency bypass; SLO/error-rate recovery after the fix | Confidence on each hypothesis; "inconclusive" is an acceptable outcome | **Read-only by default.** Each action needs approval through mobile or Slack with a 10-minute escalation. Code fixes are spawned as `dev` work items. Precedent: Datadog's agent recommends only, unless a guardrail allows an action ([Datadog Bits guardrails](https://docs.datadoghq.com/bits_ai/bits_remediation/guardrails.md)) |
| **devops** | Infra requests, drift, scheduled upgrades → `iac/plan` (plan JSON), Kubernetes manifests | OPA/Conftest, Checkov, Infracost, change windows, Atlantis-style "base unchanged since plan" ([Atlantis](https://www.runatlantis.io/docs/command-requirements.html)), admission warn/enforce | Blast-radius summary | Two-person rule at high tier; Security required for IAM changes; **apply credentials released only after approval** |
| **pm** | Feature requests → `doc/spec` (EARS requirements), `tracker/issue_set` | Template complete; no `[NEEDS CLARIFICATION]` markers left ([Spec Kit](https://github.com/github/spec-kit)); EARS syntax lint; traceability links from requirement to task to PR | Rubric score at `soft_mandatory` (override needs a written exception) | Per-group quorum (product + engineering). The effector creates the issues and **spawns `dev` work items** |
| **design** | Design requests, component updates → `figma/branch` + Storybook PR | Visual diff against baseline (Chromatic/Percy/Playwright), axe flagging only new violations, design-token lint | Design critique | A human accepts the new visual baseline. Design-review approval. The effector publishes the branch or merges the Storybook PR |

Two examples of how a template changes for another domain:

```yaml
# sre.investigate: read-only until a human approves an action
kind: WorkflowTemplate
metadata: { name: sre.investigate, domain: sre, version: 2 }
spec:
  intake: { sources: [{ type: pagerduty.incident_triggered }, { type: sentry.issue_alert }] }
  defaults: { permissions: read_only, limits: { max_minutes: 20 } }
  stages:
    - {
        id: investigate,
        kind: agent,
        profile: sre-readonly,
        outputs: [hypotheses],
        gates: [citations_resolve],
      }
    - {
        id: propose,
        kind: agent,
        outputs: [mitigation_plan],
        when: "hypotheses.top.confidence >= 'medium'",
      }
    - { id: approve, kind: approval, policy: oncall_fast } # resolver: on-call; escalate after 10m
    - { id: act, kind: effect, effector: runbook.exec } # credentials minted only now
    - { id: confirm, kind: verify_live, gates: [slo_recovered] }
    - { id: fix, kind: spawn, template: dev.issue-to-pr, when: "mitigation_plan.needs_code_fix" }
---
# devops.plan-apply: plan, check with policies, approve, then apply
stages:
  - {
      id: plan,
      kind: agent,
      profile: iac,
      outputs: [plan],
      gates: [opa, checkov, infracost_budget, change_window],
    }
  - {
      id: review,
      kind: approval,
      policy: "{{ risk.tier == 'high' ? 'two_person_plus_security' : 'one' }}",
    }
  - {
      id: apply,
      kind: effect,
      effector: terraform.apply,
      preconditions: [base_unchanged_since_plan],
    }
```

**Order of packs:**

1. **dev**
2. **perf**: reuses the dev pack's artifacts and effectors. It needs only the `loop` and `fanout` stage kinds and the benchmark gates.
3. **sre**, read-only investigations: lowest risk, high value, and cheap evidence gates.
4. **devops**, plan/apply: mature policy tools exist to reuse.
5. **pm**: specs that feed dev.
6. **design**: the Figma write APIs are still beta.

### 4.1 Worked example: algorithm optimization, end to end

**Short answer: yes.** An optimization job is a search built around an expensive, noisy measurement. It uses the same model as all other work, plus three additions in this plan:

- the `loop` and `fanout` stage kinds (§2.1)
- a `bench` runner class: exclusive hardware, or a measurement method that cancels out noise
- the `perf` pack's gates: `differential_test`, `aa_noise` and `bench_compare`

DeepMind's AlphaEvolve works this way: a model generates candidate programs, and "automated evaluators that verify answers" score them. DeepMind reports a 23% speedup on a Gemini kernel, and a scheduling heuristic that recovers 0.7% of Google's worldwide compute ([DeepMind](https://deepmind.google/discover/blog/alphaevolve-a-gemini-powered-coding-agent-for-designing-advanced-algorithms/)). OpenEvolve is an open-source take on it ([OpenEvolve](https://huggingface.co/blog/codelion/openevolve)). The factory adds the parts those systems leave to the user: a trusted yardstick, reproducible measurement, budgets, review, and a check in production.

```mermaid
flowchart LR
  A["intake: target + constraints"] --> B["frame: benchmark spec"]
  B --> B2["approval: the yardstick"]
  B2 --> C["baseline: A/A noise check + measure"]
  C --> D["search: fanout of K candidates"]
  D -->|"gates per candidate, keep top k"| D
  D -->|"plateau or budget"| E["confirm: fresh measurements, held-out inputs"]
  E -->|"not better"| N["no_op: report what was tried"]
  E -->|"better"| F["review approval"]
  F --> G["effect: PR + merge"]
  G --> H["verify_live: production metric"]
```

1. **Intake.** A work item names the target (for example, minimize the wall time of `pricing.solve` on the large workload), the constraints (identical output, memory up at most 10%) and a budget. A performance-regression alert can also start one.
2. **Frame the yardstick.** An agent writes or completes:
   - the benchmark harness
   - the correctness oracle: baseline outputs on a corpus, property tests, and a differential fuzzer against the baseline implementation
   - a proposed held-out input set

   **A person approves this before any search starts.** From then on, the harness, the oracle and the held-out inputs are protected paths for the rest of the run.
3. **Baseline.** On the `bench` pool, measure the baseline many times and run an **A/A test**: the baseline against itself. If the A/A "difference" is wider than half the minimum effect asked for, the environment is too noisy to detect that effect. The run blocks with that reason instead of producing meaningless winners.
4. **Search.** A `loop` of `fanout` generations:
   - Each generation runs K agents in parallel, each in its own sandbox and branch.
   - They see the code, the baseline's profile (flame graphs), and a run-scoped blackboard of what earlier candidates tried and how they scored (§5.8).
   - Agents can run the public benchmark in their own box while they iterate. Those numbers are noisy and don't count.
   - Each candidate passes the cheap gates first: protected paths, diff cap, build, and differential tests with a fresh fuzz seed. Then a quick benchmark runs on the `bench` pool.
   - Selection keeps the top k on a Pareto front (speedup versus diff size and memory) as parents for the next generation. Evolutionary search keeps several good candidates for the same reason GEPA keeps a Pareto front: to avoid getting stuck on one local best ([GEPA](https://arxiv.org/abs/2507.19457)).
   - The loop stops at a plateau (for example, two generations without improvement), at a generation cap, or when the budget runs out.
5. **Confirm.** This step makes "the best one actually improves" true. Picking the best of many noisy measurements overstates its gain (the winner's curse), so the numbers used for selection are never reused. The confirmation gate:
   - starts a fresh verifier on the `bench` pool, with the harness taken from the approved baseline commit, never from the candidate's branch
   - runs baseline and candidate interleaved in random order, or at the same time as a "duet". The duet method's authors measured about 5× better accuracy on average for JVM benchmarks and 37× for SPEC CPU 2017 on cloud VMs ([Bulej et al., ICPE 2020](https://arxiv.org/abs/2001.05811))
   - uses the held-out inputs the agents never saw, at several sizes
   - checks the output against the oracle on every timed run, not in a separate pass
   - passes only if the lower bound of the 95% confidence interval on the speedup clears the minimum effect, and no guard metric (memory, p99 latency, the rest of the benchmark suite) regresses beyond its tolerance

   If nothing clears the bar, the run ends as `no_op` with a report of what was tried. That is a valid outcome.
6. **Review.** The evidence card shows:
   - the speedup with its confidence interval, and both distributions
   - flame graphs before and after
   - the correctness evidence and the diff
   - the tree of candidates, and the cost

   CODEOWNERS approve.
7. **Effect and live check.** The PR merges. `verify_live` watches the production metric for a window, and continuous benchmarking on the main branch catches later regressions.

**Why the yardstick is locked.** Optimization tasks are where agents cheat most.

- METR saw o3 overwrite "the timing function so that it always returns shorter measurements" and monkey-patch evaluators. Telling models not to cheat "had a nearly negligible effect" ([METR, 2025](https://metr.org/blog/2025-06-05-recent-reward-hacking)).
- Sakana walked back its "AI CUDA Engineer" speedups after the system "found a memory exploit in the evaluation code" that let it skip correctness checks ([TechCrunch](https://techcrunch.com/2025/02/21/sakana-walks-back-claims-that-its-ai-can-dramatically-speed-up-model-training/)).

So the defenses are structural:

- the agent never touches the harness or the timer
- measurement runs outside the agent's sandbox
- inputs are held out
- correctness is checked on every timed run

**Measurement hardware.** `runners/bench.yaml` declares:

- `exclusive: true`: no other lease runs on that machine during a measurement
- CPU pinning
- a fixed CPU frequency governor

The best option is a dedicated machine, such as an office Mac mini or a bare-metal instance. Shared cloud sandboxes are fine for the search's quick scores, but for confirmation only with the duet method. GPU kernels route to a GPU pool.

For CPU-bound code, a simulated instruction-cost measure is a useful second signal; CodSpeed says its simulation has under 1% variance ([CodSpeed](https://codspeed.io/docs/instruments/cpu)). But wall time on the target hardware is the result that counts.

**Sketch of the workflow file**

```yaml
kind: WorkflowTemplate
metadata: { name: perf.optimize, domain: software, version: 1 }
spec:
  params:
    target: { benchmark: "bench/test_solve.py::large", metric: wall_time, direction: minimize }
    guards: [{ metric: peak_rss, max_regression: 0.10 }, { suite: "bench/", max_regression: 0.02 }]
    min_effect: 0.03 # at least 3% faster, at the lower 95% bound
  defaults: { limits: { max_cost_usd: 200, max_hours: 8 } }
  stages:
    - {
        id: frame,
        kind: agent,
        profile: perf-frame,
        outputs: [bench_spec],
        gates: [harness_runs, oracle_complete],
        approval: yardstick,
      }
    - { id: baseline, kind: gate, runner: bench, gates: [aa_noise], outputs: [baseline] }
    - id: search
      kind: loop
      until: "loop.generations_without_gain >= 2 || loop.generation >= 6"
      body:
        - id: generate
          kind: fanout
          width: 6
          share: blackboard
          stage: { kind: agent, profile: perf-optimize, outputs: [candidate] }
          gates: [protected_paths, diff_limits, build, differential_test, quick_bench]
          select: { strategy: pareto, objectives: ["quick_bench.speedup", "-diff.lines"], keep: 3 }
    - {
        id: confirm,
        kind: gate,
        runner: bench,
        input: search.best,
        gates: [differential_test_holdout, bench_compare, guard_metrics],
        on_fail: no_op,
      }
    - { id: review, kind: approval, policy: one }
    - { id: merge, kind: effect, effector: github.merge_pull_request }
    - { id: live, kind: verify_live, gates: [prod_latency, continuous_bench], window: 7d }
  gates:
    protected_paths:
      {
        kind: builtin.protected_paths,
        paths: ["bench/**", "tests/oracle/**"],
        enforcement: hard_mandatory,
      }
    aa_noise:
      {
        kind: builtin.bench_compare,
        compare: baseline_vs_baseline,
        pass_when: "ci95.half_width < params.min_effect / 2.0",
      }
    quick_bench:
      { kind: builtin.bench_compare, reps: 10, order: interleaved, enforcement: advisory }
    bench_compare:
      {
        kind: builtin.bench_compare,
        reps: 50,
        order: random_interleaved,
        inputs: holdout,
        fresh_measurements: true,
        pass_when: "ci95.lower >= 1.0 + params.min_effect",
        enforcement: hard_mandatory,
      }
```

The thresholds are illustrative.

**The same shape fits other work.** `loop` + `fanout` + confirm isn't specific to performance. It also fits:

- query and index tuning
- cloud cost reduction, with Infracost as the measure
- choosing prompts and models for the factory's own stages (§5.12)
- design variants judged against a rubric

---

## 5. Architecture

### 5.1 Components

```mermaid
flowchart LR
  subgraph Sources["Intake sources"]
    GH["GitHub / GitLab"]
    TR["Linear / Jira"]
    SL["Slack (Socket Mode)"]
    AL["Sentry / PagerDuty"]
    CR["Cron / API / signed webhooks"]
  end
  RL["Hosted webhook relay (optional)"]
  subgraph CO["Coordinator: laptop, always-on peer, or hosted"]
    IN["Intake + event ledger"]
    WF["Workflow interpreter: reducer + outbox + timers"]
    PO["Policy: gates, approvals, autonomy"]
    LM["Lease manager"]
    CX["Team context service"]
    BR["Credential broker"]
    RR["Resource resolver: ARR adapter + mirror"]
    AP["REST API + factory MCP"]
    UI["Web UI"]
    ES[("Event store: SQLite or Postgres")]
    BS[("Blob store: fs or S3")]
  end
  GW["MCP gateway (agentgateway)"]
  ARR[("AgenticResourceRegistry")]
  UP["Upstream MCP servers and APIs"]
  subgraph WK["Worker: anywhere"]
    W["factory-worker"]
    EP["Egress + git proxy"]
    subgraph SB["Agent sandbox: Docker, SSH VM, E2B, Vercel, Modal..."]
      HD["Harness driver: Claude Code / Codex / OpenCode"]
    end
    VS["Verifier sandbox"]
  end
  Sources --> IN
  Sources -.-> RL -.-> IN
  W -- "outbound HTTPS / tailnet: leases, events, artifacts" --> AP
  HD -- "all egress" --> EP
  EP -- "run token attached" --> GW
  GW -- "token exchange" --> BR
  GW --> UP
  RR --> ARR
```

### 5.2 Coordinator internals

**Event store.** Holds every event, append-only:

- `event_id = <node_id>:<seq>`, gapless per node
- a hybrid logical clock timestamp
- `tenant`
- the stream (a work item or run)
- `type`, `payload`, causation and correlation IDs

Large payloads (transcripts, logs) go to the blob store by hash. **We keep the full history.** It is the audit trail, the ledger's source and the replay input. (T3 Code prunes its event log to about a day; we deliberately don't.)

**Interpreter.** Each command (from intake, the API, a worker or a timer) passes policy validation and goes into a pure reducer: `(state, command) → events`. Then one transaction:

1. appends the events
2. updates the projections
3. enqueues outbox effects
4. sets timers

This is the pattern T3 Code uses (commands, events, projections, receipts and outbox committed in one SQLite transaction; [t3code_review.md](../research_notes/Software%20factory%20architecture%20plan/t3code_review.md)). Here it is applied to declarative workflows rather than chat threads.

**Outbox workers.** They carry out side effects: provision a sandbox, post a comment, call an effector. Each has an idempotency key, `run:stage:attempt:effect`, and records its result as an event.

**Timers.** One table and one scheduler loop handle:

- approval reminders, escalation and expiry
- lease expiry
- budget wall-clock limits
- revert watches

**Leases.** Work is leased to a worker with an expiry and a heartbeat (about 60 seconds, like Claude Code's self-hosted runners). Each lease carries the coordinator **epoch**, and workers reject commands from a stale epoch.

**Projections.** Runs, Inbox, ledger, gate statistics and the context index. All can be rebuilt (`factory replay`).

**Why not Temporal, DBOS, Restate or the Vercel Workflow SDK** ([infra_sandbox_sync_workflow.md](../research_notes/Software%20factory%20architecture%20plan/infra_sandbox_sync_workflow.md)):

- Our workflows are data, interpreted by one generic loop. Durable-execution engines are built for workflows written as code.
- An engine adds a second state store that would need syncing between peers, or pinning to one node.
- Temporal's dev server is for development only, and Temporal Cloud bills every signal, timer and retry.
- Restate is BSL-licensed and Inngest SSPL-licensed.

We keep an `Orchestrator` seam (start, await signal, sleep, retry) so that hosted mode can move to Temporal or DBOS if the interpreter's complexity ever justifies it.

### 5.3 Execution: workers, pools and bring-your-own sandboxes

**Workers pull work.** Every 2026 product converges on this model: GitHub runners, Buildkite, Coder provisioners, Warp's `oz-agent-worker`, Cursor workers, Claude Code self-hosted runners.

`factory-worker` runs anywhere: in-process for solo mode, a laptop daemon, a VM, or a Kubernetes deployment. It:

1. Registers its node ID, pools and tags, configured providers and capacity.
2. Connects out (HTTPS/WebSocket, or the tailnet).
3. Claims leases and heartbeats.
4. Provisions sandboxes, streams events and uploads artifacts.

It needs no inbound ports.

**The sandbox interface.** A portable core plus capability flags, in TypeScript:

```ts
interface SandboxProvider {
  capabilities(): Caps; // pause, fork, snapshot, egressPolicy, secretInjection, gpu, warmPool, costReport
  create(spec: {
    image?: string;
    devcontainer?: string;
    snapshot?: string;
    resources: Resources;
    env: Record<string, string>;
    labels: Labels;
    ttl: Duration;
    network: EgressPolicy;
    ports?: number[];
  }): Promise<Sandbox>;
  list(labels: Labels): Promise<SandboxRef[]>;
}
interface Sandbox {
  exec(cmd: string[], opts?): Process; // stream, wait, kill
  files: { read; write; putTar; getTar };
  expose(port: number): Promise<URL>;
  stop(): Promise<void>;
  destroy(): Promise<UsageReport | void>;
  pause?();
  resume?();
  fork?(n: number);
  snapshot?(): Promise<SnapshotRef>;
}
```

This is the intersection of ComputeSDK's required methods and the OpenHands V1 workspace class. ComputeSDK is MIT-licensed, with about 80 adapters ([ComputeSDK](https://github.com/computesdk/computesdk)).

**Adapters**

| Phase | Adapters |
|---|---|
| 1 | `docker` (also covers Podman, Colima and OrbStack through the Docker API); `ssh` (any VM from any provider: the worker runs Docker there, or uses one VM per run); **one** cloud microVM provider (E2B or Vercel Sandbox) |
| 2–3 | Modal, Fly Machines, Kubernetes `agent-sandbox` with warm pools ([kubernetes-sigs/agent-sandbox](https://github.com/kubernetes-sigs/agent-sandbox)), Apple `container`, microsandbox, a **ComputeSDK bridge** for the long tail, and GitHub Actions runners as a provider for verification jobs |

**Capabilities that don't port, and our fallbacks**

| Capability | Fallback when the provider lacks it |
|---|---|
| Memory-preserving pause and fork | Push a work-in-progress branch plus a session bundle, then rehydrate in a fresh box. Pause and fork are only optimizations |
| Egress control | Our egress proxy |
| Secrets injected outside the box | Our egress proxy |
| Cost reports | Wall-clock time × declared resources |

**Sandboxes never wait on humans.** Session caps are about 24 h on E2B Pro, Modal and Vercel Pro, and 45–60 min on hobby plans. So before any approval or question, the worker:

1. pushes the branch
2. exports the harness session bundle
3. destroys the box

Then it rehydrates later. This is also what makes moving providers safe: no state lives only inside a sandbox.

**Environment definition.** `devcontainer.json` is the portable environment spec. A runner overlay adds resources, setup commands, verify commands, an egress allowlist, secret bindings and lifetime. Images are built and cached per provider.

**Isolation tiers are shown on every run:** microVM, container, VM-per-run, or `direct` (no isolation). `direct` is off by default and only allowed for trusted solo runs.

**Moving between local and cloud is a routing change**, for example:

```yaml
routing:
  - when: "work.risk == 'low'"   pool: cloud
  - when: "work.repo == 'acme/secret-sauce'"  pool: office-mac-mini
  - default: laptop
```

Workflows and profiles don't change.

### 5.4 Harness drivers

`HarnessDriver` is our interface, modeled on T3 Code's `ProviderAdapterV2` and its capability matrix ([ProviderAdapter.ts](https://github.com/pingdotgg/t3code/blob/f9b19a7f855b7e10f057cab6b4bc17ea43188623/packages/provider-core/src/server/ProviderAdapter.ts#L736-L874); [orchestrationV2.ts](https://github.com/pingdotgg/t3code/blob/f9b19a7f855b7e10f057cab6b4bc17ea43188623/packages/contracts/src/orchestrationV2.ts#L300-L422)).

- **Methods:** `capabilities()`, `start(sessionSpec) → events`, `followUp(msg)`, `interrupt()`, `exportSession() → bundle`, `resume(bundle)`, `usage()`.
- **Normalized events:** message, tool call/result, file change, plan, question, usage, error, done.

**Candidates for the in-box driver.** The Phase 0 spike decides.

| Option | Pros | Cons |
|---|---|---|
| **Rivet Sandbox Agent**: a static Rust binary inside the box with one HTTP/SSE API for Claude Code, Codex, OpenCode, Cursor, Amp and Pi; event streams resumable from an offset ([rivet-dev/agents](https://github.com/rivet-dev/agents/tree/main/sandbox-agent)) | Purpose-built; one binary for any image; Apache-2.0; about 255k npm downloads a month | Young (about 1.65k stars), and it has already moved repos |
| **Thin exec driver**: `claude -p --output-format stream-json`, `codex exec --json`, parsed line by line | We control it; tiny; no extra binary | One driver per harness; resume and interrupt fidelity varies |
| **Adapted T3 adapters** | Richest: steering, fork, rollback, approvals | Effect 4; the Claude and Codex adapters are 15k and 9k lines tied to about 40 server internals; size L |

**Default:** Rivet if it passes a conformance suite built on T3's approach of replaying recorded sessions. Otherwise the thin exec driver for Claude Code and Codex in Phase 1. Either way, T3's capability matrix becomes our contract.

**Harness isolation.** The repo is an untrusted source of agent config ([mcp_auth_skills_arr.md](../research_notes/Software%20factory%20architecture%20plan/mcp_auth_skills_arr.md)).

- **Claude Code:**
  - Run with a run-owned `CLAUDE_CONFIG_DIR`, `--setting-sources user`, `--strict-mcp-config --mcp-config <generated>`, and `--plugin-dir <rendered>`.
  - Check that the `system/init` event lists exactly the expected tools and skills, and fail the run if not.
- **Codex and OpenCode:** a throwaway `HOME` with generated config.
- **Repo-supplied config:** hooks, `.mcp.json` and skills are off unless the repo is marked trusted.

**Questions mid-run.** The agent calls the factory MCP tool `ask`, the driver ends the turn, and the run becomes `awaiting_input`. When the answer arrives, the session resumes from its bundle in a fresh box.

**Models.** Bring your own keys, with harness and model chosen per stage. For example: triage on a cheap model, implementation on a frontier model, and the judge on a _different vendor's_ model.

**Licensing.** Claude Code's license is "All rights reserved" (prior report). We don't bake it into images we distribute; it is installed at run time from the vendor. Before marketing unattended use, check each vendor's terms for automated use of subscriptions versus API keys.

### 5.5 Verification service

**Where gates run.** Gates run in a **verifier sandbox** built from the artifact, such as a clean checkout of the PR head. Never in the agent's box. The agent can't edit what verifies it.

**Built-in gates in Phase 1:**

- `required_checks`: fails closed if a required check is missing.
- `fail_to_pass`: new or changed tests run on the base and must fail, then pass on head. It runs mechanically, not by asking an agent; addyosmani/factory asks a verifier agent to prove the same thing.
- `protected_paths`: auth, billing, migrations, infra, CI config, and `.factory/` itself.
- `diff_limits`.
- `dedupe`: no other open run or PR for the same work item.
- `secret_scan`.
- `changed_files_match_intent`: a CEL check comparing declared scope to the diff.

**Policy language.**

- CEL is embedded for `when` expressions, risk classification and policy gates. It is the same language agentgateway and Kubernetes use.
- Rego is available as a `command` gate through `conftest`, for the DevOps pack.

**LLM judge.**

- Runs on a different model, in a fresh context, seeing only the work item and the artifact.
- Uses a rubric file and returns structured output: `{verdict, findings[], confidence}`.
- Advisory by default. A calibration queue compares its verdicts with human decisions. It can be promoted to `soft_mandatory` once agreement passes a threshold.

**Evidence bundle.**

- Content-addressed: command logs, JUnit reports, screenshots, judge findings, cost and transcript link.
- Rendered as a GitHub check run, the "evidence card", and in the UI.

**When gates run**

| Trigger | What runs |
|---|---|
| An agent stage calls `submit` | That stage's gates, against the submitted artifact |
| A new version of an artifact (an agent retry, a person's push, an edit) | All of its gates again. Earlier results and approvals stop counting |
| Just before an effect | Freshness preconditions. If the base branch moved, the change is rebased and its gates re-run on the new base, or the merge queue does this |
| After an effect | `verify_live` gates over a watch window: post-merge CI, deploy health, SLO recovery, a production metric |
| A PR from another agent or a person (verify-only mode) | The gate set matched by label or author, on every push |
| On a schedule | Shadow gates and judge-calibration samples |

**Order inside one pass.** Cheapest first. The pass stops at the first mandatory failure.

1. Static checks, in seconds: protected paths, diff limits, secret scan, dedupe, scope matches intent.
2. Execution in the verifier sandbox, in minutes: build, tests, `fail_to_pass`, `command` gates.
3. External checks, waited on with a timeout: required CI, Chromatic, Infracost.
4. The LLM judge, last, and only once the mandatory gates pass, so failing work doesn't pay for a review.

Gates in the same tier run in parallel. Results are cached by (gate definition digest, artifact hash, base SHA), so an unchanged combination is never re-run.

**Rebases and approvals.** Binding approvals to a hash would mean every rebase clears them. To avoid churning reviewers: if a rebase applies cleanly and the change's `git patch-id` is unchanged, the approval carries over, but all gates re-run on the new base. Any other change clears it.

**When a gate fails**

| Enforcement | On `fail` |
|---|---|
| `shadow` | Recorded only. Its statistics decide whether the gate gets promoted |
| `advisory` | Shown on the evidence card. The run continues, but it can't be auto-approved |
| `soft_mandatory` | Blocks. Someone with override rights, other than the requester and the agent, can waive it with a written reason. The waiver is recorded and counted |
| `hard_mandatory` | Blocks. Fix it or reject the work; there is no waiver |

What happens next:

1. **Fail or error?** `fail` means the artifact is wrong. `error` means the gate itself broke, for example the verifier died or a dependency download timed out.
   - An `error` is retried once, without using up the agent's retries.
   - If it persists, a mandatory gate fails closed, and the run blocks as `gate_error`. The workflow maintainer owns that, not the requester.
2. **Flaky tests.** A test that fails and then passes on an automatic rerun passes the gate. It is flagged on the evidence card and listed in Insights.
3. **Feedback to the agent.** With `on_gate_fail: feedback_to: implement`, the agent gets a structured failure artifact, not raw logs:
   - which gate failed, and the failing test names
   - a log excerpt, capped in tokens
   - the command to reproduce it

   Its session resumes from the bundle in a fresh box, as a new attempt.
4. **Retries are capped** (`max_gate_retries`, default 2). If the same failure fingerprint appears twice in a row, the run stops early instead of burning budget.
5. **Retries used up.** The run becomes `blocked: gate_failed` in the Inbox, owned by the requester, who can:
   - send guidance, which goes to the agent as one more attempt
   - take over: the branch and sandbox are handed to a person, whose pushes go through the same gates
   - waive the gate, for soft gates only
   - reject the work
6. **`inconclusive`** goes to a person as a decision. Their answer is recorded and feeds judge calibration.

Every failure goes into the ledger with its fingerprint. That is the main input to the self-improvement loop (§5.12).

**Verify-only mode.** The same gates run on PRs that other agents (Copilot, Warp, Claude Code Action, Devin) or humans open. They are matched by label or bot author and posted as a required check. This is the first thing we ship (§9).

**Earned autonomy.** Applies per (template, action, scope).

- **Modes:** `approve` → `shadow` (a human still approves, and the system records what auto mode would have done) → `auto` (auto-approved, with sampled audits).
- **Promotion** is based on the ledger's track record.
- **Demotion is automatic** on a revert or an incident linked to an auto-approved run.
- **Never auto-approved:** protected paths, IAM changes and production data.
- **A team-wide kill switch** turns autonomy off.

Renovate's automerge settings are the closest working precedent ([Renovate automerge](https://docs.renovatebot.com/key-concepts/automerge/)). No product promotes autonomy automatically yet.

**Replay evals (Phase 4).** Resolved ledger entries become private test cases. `factory eval --candidate <profile|skill|model|harness>` re-runs them before an upgrade, the way Warp's benchmarks do.

### 5.6 Identity, credentials and end-to-end MCP authentication

**Who the principals are**

- **user:** an identity-provider subject, or a tailnet identity in peer mode. Owns personal connections.
- **team:** owns the bot installs, policies and task profiles.
- **bot:** the factory's GitHub App and Linear app user (`actor=app`), among others.
- **run:** a factory-signed JWT that lives for the run's budget, with these claims:
  - `sub=run:<id>`, `act=bot`, `obo=<user>` (optional)
  - `team`, `profile`
  - allowed servers and tools, and maximum scopes

**Who acts**

| Trigger | Reads | Writes |
|---|---|---|
| Alerts and schedules | Team bot | Team bot (through effectors) |
| A person filed or requested the work | That person's grants, if policy allows; otherwise the bot | Bot through effectors, recording the person as requester |
| Destructive scopes | — | Always a human approval stage first |

**Placement: all outside the sandbox**

- **Credential broker** (control plane): holds refresh tokens keyed by (issuer, subject, resource) and mints short-lived tokens bound to an audience.
- **MCP gateway:** we adopt **agentgateway** (Linux Foundation, Apache-2.0, per-tool CEL policy on token claims; [agentgateway](https://github.com/agentgateway/agentgateway)), with **Pomerium** (Apache-2.0) as the alternative. The gateway:
  - validates the run token
  - filters `tools/list` to the profile's allowlist
  - asks the broker to exchange the run token for an upstream token
  - calls upstream as an OAuth client

  Its open-source token exchange may be enterprise-only (secondary source), which is one reason the broker is ours. Third-party servers that only speak stdio run _next to_ the gateway, never in the sandbox.
- **Egress proxy:** default-deny. It attaches the run token only to requests bound for the gateway, so even the run token never sits in the sandbox.
- **Git proxy:** holds a one-hour GitHub App installation token scoped to the target repo. It refuses pushes outside `factory/<run>/*`.
- **Package registries** get read-only credentials.

**Why we build the broker.** Claude Code `-p` and Agent SDK sessions can't run OAuth; they report `needs-auth`. Codex and OpenCode document only interactive logins. Unattended runs therefore need tokens obtained by something else and injected outside the box ([mcp_auth_skills_arr.md](../research_notes/Software%20factory%20architecture%20plan/mcp_auth_skills_arr.md)).

**Auth flows.** These follow MCP spec 2026-07-28: OAuth 2.1, Protected Resource Metadata (RFC 9728), `resource` (RFC 8707) on every request, `iss` validation (RFC 9207), and no token passthrough. DCR is deprecated in favor of Client ID Metadata Documents ([MCP changelog](https://modelcontextprotocol.io/specification/2026-07-28/changelog)).

1. **Connecting a server, once per user or team.**
   - The factory is the OAuth client, with a CIMD client ID. Hosted: our own URL. Local: a static CIMD document the project publishes, with loopback redirects. Check AS support per provider.
   - Uses PKCE, `offline_access` and `iss` checks.
   - Falls back to DCR where an authorization server still requires it.
   - Device flow covers operator boxes with no browser.
2. **Enterprise customers:** Enterprise-Managed Authorization (ID-JAG / Cross-App Access). Users exchange their identity-provider session, so there is no per-user consent screen ([MCP extension](https://modelcontextprotocol.io/extensions/auth/enterprise-managed-authorization)).
3. **Internal MCP servers:** OAuth Client Credentials with `private_key_jwt`, or they trust run JWTs directly through our JWKS.
4. **Unattended run:**
   - A **preflight** checks every grant the profile needs.
   - A missing grant blocks the run as `needs_connection` with a "Connect Sentry" link, instead of failing halfway.
   - When an upstream server returns `403 insufficient_scope`, the gateway asks the broker for more scope. Policy may allow it. Otherwise the run pauses for approval or reconnection, because refresh tokens can't widen scope.
   - Everything is revoked at teardown.

**Secret storage**

- **Solo:** the OS keychain, or an age-encrypted file.
- **Peers:** coordinator-held and encrypted at rest.
- **Hosted:** per-tenant KMS envelope encryption.
- **Optional backends:** 1Password (adapt T3's `secret-provider-onepassword`), Vault, Infisical.

### 5.7 Skills, ARR and loading resources per task

**A task profile picks the resources.** Triage classifies the work item, and a CEL `match` picks a **TaskProfile**:

```yaml
kind: TaskProfile
metadata: { name: bugfix-small }
spec:
  match: "work.domain == 'software' && work.class in ['bugfix','test','deps','ci','docs']"
  resources:
    arr: { agent: acme/web-bugfix, version: 1.4.2, digest: "sha256:…" } # pinned bundle
    extra_skills: { search: true, namespaces: [acme, vetted], max: 3 } # text skills only
  mcp:
    - { server: github, tools: [get_issue, get_file_contents, list_pull_requests] }
    - { server: sentry, tools: [get_issue_details] }
  context: { budget_tokens: 12000, include: [decisions, conventions, related_runs] }
```

**Resolution at run start, in the control plane:**

1. Look up the profile's pinned ARR agent. Compare it with the server's lock (`GET /agents/{id}/versions/{v}/lock`) and **fail closed on any mismatch**.
2. Optionally search ARR (`POST /api/v1/ard/search`) for extra approved text skills within policy. Never extra MCP servers.
3. Render for the run's harness into a staging directory with `observal agent pull --strict --no-prompt --output json`. Use a bot token from the broker and **pass no secrets**. MCP components are published in ARR as gateway URLs.
4. Check artifact digests, then copy only the rendered files into the run-owned config directory in the sandbox.
5. Record the bundle, digests and initial context size in the run ledger.

This avoids the ARR flaw that would otherwise leak credentials: secrets passed with `--env/--header` are "sent to the ARR server" and written as literal values into harness config ([mcp_auth_skills_arr.md](../research_notes/Software%20factory%20architecture%20plan/mcp_auth_skills_arr.md)).

**Asking for more mid-run.** The agent calls `resources.request(kind, query)`.

- Text skills can be loaded into the running session after a policy check and an ARR search.
- A new MCP server needs a harness restart, so it becomes a new stage, with an approval if policy says so.

**Resource backends.** `ResourceResolver` is an interface with three backends:

- **ARR:** teams and hosted.
- **git catalog:** for solo use with no infrastructure. `.factory/resources/` plus a lockfile in the same digest format.
- **mirror:** a content-addressed cache keyed by (kind, uuid, version, digest), plus cached rendered bundles. Lets offline runs, air-gapped runs and replays work while ARR is down.

ARR's self-hosted stack is ten services (FastAPI, Postgres 18, ClickHouse, Redis; prior report), so a solo laptop never requires it.

**Keeping context small, in layers**

1. A small bundle per profile, instead of one large install.
2. `tools/list` filtered at the gateway, which works on every harness.
3. Deferred tool loading where the harness supports it. Claude Code defers MCP tools by default, and Anthropic measured an 85% token cut ([Anthropic](https://www.anthropic.com/engineering/advanced-tool-use)).
4. A CLI plus a skill, or "code mode", instead of a wide MCP server for big APIs. Anthropic measured 150k → 2k tokens ([Anthropic](https://www.anthropic.com/engineering/code-execution-with-mcp)).
5. A token budget for each context pack.

The ledger records initial context tokens per profile, so evals can check that leaner profiles don't cost acceptance. Skills are not free wins: SkillsBench found curated skills add only 4.5 points on software tasks and hurt 16 of 84 tasks (prior report). So every profile change goes through replay evals.

### 5.8 Sharing context and coordinating agents across the team

This is native's design, rebuilt as a networked, multi-writer service inside the coordinator (§7.1).

- **Typed records:** Decision, Spec, Convention, Runbook, Note and RunSummary.
  - Relations: `supersedes`, `depends_on`, `blocks`, `derived_from`.
  - Scopes: team, project, repo.
  - Event-sourced, with point-in-time reads.
- **Retrieval:**
  - full-text search plus structured queries in Phase 1–2, and embeddings later
  - results are always bounded and paged
- **Context pack assembler.** For each run it packs, within the profile's token budget:
  - the work item
  - linked decisions and specs (following relations; superseded ones excluded)
  - the repo's AGENTS.md table of contents
  - summaries of related past runs
- **Lean factory MCP.** About 9 tools, plus a describe/call pair for the long tail:
  - `work.get`, `context.search`, `context.get`
  - `context.record` (reviewed if policy requires)
  - `ask`, `propose_action`, `resources.request`
  - `submit`: structured stage output checked against a schema, like T3's `t3_submit_output`
  - `progress`

  Each session gets a hashed, expiring token, and **a child session can't get more scope than its parent** (the T3 pattern).
- **Coordination:**
  - **Leased claims with heartbeats.** native's claims "do not expire," so a stuck claim needs an operator.
  - **Path reservations:** advisory leases on globs, so parallel agents avoid merge conflicts.
  - **An intent briefing** at run start: "two other runs touch `billing/**`."
- **CRDTs** (Automerge or Loro) only for documents people edit together, such as specs. Never for run state, approvals or billing.
- **Developers' own sessions** in T3 Code, Claude Code or Codex can connect to the factory MCP to claim a work item and **submit their work into the same gates**. Warp's Factory MCP has no scopes and doesn't lock tasks.

#### Agents working on the same task

**The rule:** agents never talk to each other directly and never share a working tree. Each agent has its own sandbox and its own branch. They coordinate through the coordinator: the run's event log is the one source of truth, and typed artifacts carry the work from one agent to the next.

**Three patterns**

| Pattern | How state moves | Example |
|---|---|---|
| **Handoff** (most common) | Stage by stage, through artifacts. The next agent gets the artifact and the evidence, not the previous agent's transcript, so a reviewer starts with a fresh context | `implement` → AI review → `implement` again, with the review findings as an artifact |
| **Parallel attempts** (`fanout`) | Same inputs; separate sandboxes and branches (`factory/<run>/b<n>`). Independent by default, because diverse attempts are what make selection worthwhile. With `share: blackboard`, siblings can read and append run-scoped notes, such as "approach X fails because Y" | Three attempts at a hard bug, keeping the best; the optimization search in §4.1 |
| **Split the work** (`fanout` with partitions) | Each branch gets a slice (paths or sub-tasks) and a path reservation. An `integrate` stage merges the branches, and the gates run again on the merged result | The frontend and backend halves of one feature |

Subagents inside one harness (Claude Code's, for example) share that harness's box. To us they are just events from one stage, with one budget and one set of gates.

**How the state syncs**

- Each agent's harness driver streams normalized events to its worker, which forwards them to the coordinator. The reducer derives stage and run state from those events, so no agent can misreport it.
- Agents read shared state through the factory MCP (`work.get`, `context.search`, `context.get`), which reads the coordinator's projections.
- Writes (`context.record`, `submit`) are commands that the reducer validates. Records are guarded by revision digests (an idea from native), so two siblings can't silently overwrite the same note.
- Code conflicts are settled by git in the `integrate` stage, never by agents editing a shared tree.
- **Selection** after a fanout is a policy: `best_by` a gate metric, an LLM judge (advisory), or a person.

### 5.9 Syncing peer machines over a VPN tunnel

**Topology.** Phase 2 has **one coordinator per team**, its only writer (ADR-0018). Every other machine runs a worker or a read-only trusted replica. There is no leader election and no Raft: in rqlite and dqlite the minority side of a partition can't write, so an offline laptop would freeze.

**Event streams and worker reports (revised in ADR-0013, ADR-0014, ADR-0018)**

- Only the coordinator writes commits to the hash-chained event log (events, command receipts, and queue changes per transaction).
- **Workers do not write event streams:** they call the coordinator's fenced `WorkerService` RPC and buffer offline reports in a local outbox.
- **Trusted read replicas** (maintainers, admins, and tagged replica nodes) pull chained commits from the coordinator to browse offline. Filtered read projections for viewers are Phase 3 (ADR-0013).

**While a node is offline**

- A worker keeps running work it already holds leases for, bounded by self-lapsing grants (data plane, git proxy, broker) that expire on the enforcing process's clock.
- When it reconnects, it retries its buffered report; if the lease expired and the work ran twice, that is recorded as `lease.conflict_detected`.
- Approvals are sequenced only by the coordinator.

**Changing coordinator.** A restart recovers everything on the single coordinator in Phase 2. Promoting a standby (`factory coordinator promote`), planned handoff, operator-fenced recovery, and safe restores from backup are **Phase 3** (ADR-0018 appendix; must solve P2-R0b's four problems).

**Is this native's SQLite approach?** Same idea, different topology. We use none of native's code or schema.

- **The shared idea:** an append-only event log with rebuildable projections, stored in SQLite on the local machine. It is one of the nine ideas we borrow (§7.1).
- **native:** one SQLite file behind one stdio process on one machine. Other machines can't connect, and team mode goes through native's hosted service.
- **Ours:** each process owns its own SQLite file, and no file is ever shared.
  - The coordinator owns the team store.
  - Each worker keeps a local outbox; each trusted replica keeps its own read-only SQLite copy of the coordinator's commit log.
  - Machines exchange commits and RPCs over the tailnet (or HTTPS with Ed25519 device keys for replica sync; an HTTPS data plane for remote workers is Phase 3). They never open each other's database or use a network filesystem.
- **Hosted:** the coordinator's store becomes Postgres. Workers keep SQLite.

Each SQLite file still has a single writer, as SQLite requires. That's fine, because only the process that owns a file ever writes to it.

**Artifacts and code**

- Artifacts are content-addressed (SHA-256), so syncing means copying the hashes a node is missing.
- Code lives in one git branch per run.

**Transport**

- Phase 2: an HTTP push/pull of chained commits, resumable from an offset.
- Phase 5, if worker counts grow: embedded NATS JetStream, one domain per node, with leases in NATS KV.
- Litestream for backup only, not for sync.

**Network layers. None is required.**

1. **Baseline:** outbound HTTPS with Ed25519 device keys serves replica sync and enrollment in Phase 2; an HTTPS data plane for remote workers is **Phase 3**.
2. **Detected Tailscale:**
   - If peers already run Tailscale, use the tailnet address and authorize with `WhoIs`, which returns the user, node and capability map. Factory roles can live in tailnet grants.
   - Workers are **tagged nodes**. They get no user identity, which is correct: a worker is not a person.
3. **Embedded, opt-in:** a small Go sidecar using `tsnet` ([tsnet](https://pkg.go.dev/tailscale.com/tsnet)). No OS-level VPN and no admin rights. Setting `ControlURL` points it at **Headscale** for teams that want no SaaS. **NetBird** (BSD-3 client with an embed package) is the fully open alternative.
4. **Fallback:** SSH to any VM.

**Webhooks in local or peer mode**, in order of preference:

1. **Polling** the GitHub and Linear APIs. Zero setup, 30–60 s latency.
2. **Slack Socket Mode** (outbound WebSocket).
3. **Tailscale Funnel or Cloudflare Tunnel.**
4. **Webhook relay (ADR-0017):** stores signed webhooks and buffers them while the coordinator sleeps. In Phase 2 the relay reads delivery bodies in plaintext (the coordinator verifies provider signatures and never trusts relay timestamps); at-rest encryption or customer-controlled ingress and the `factory relay serve` CLI subcommand move to **Phase 3**.

**Limits to plan around**

- Tailscale's free Personal plan covers **6 users** and 50 tagged resources ([Tailscale pricing](https://tailscale.com/pricing)).
- Its coordination server is proprietary.
- Headscale runs one tailnet per server and has no Funnel.

### 5.10 UI

**Information architecture.** Distilled from Devin, Graphite, Linear, Conductor, Spacelift, Temporal and Warp ([workflow_gates_and_ui.md](../research_notes/Software%20factory%20architecture%20plan/workflow_gates_and_ui.md)).

1. **Inbox ("Needs you")**, the landing page.
   - Sections are saved queries: Approvals for you, Questions, Override requests, Inconclusive, Blocked, Returned to you.
   - It is **team-wide**, with a "mine" filter. Warp's Home is "personal, not a team-wide feed" ([Warp Home](https://docs.warp.dev/factories/factory-home/)).
   - Keyboard triage.
2. **Runs:** a board grouped by state plus a table, with child runs and attempts nested under their work item.
   - Bulk cancel, retry and archive.
   - Bulk approve is guarded: only rows from the same template, low tier, with all gates passing.
3. **Work items**, with trace links from spec to PR to deploy.
4. **Run detail**, with tabs:
   - **Decision**: the artifact hash being approved; stale approvals are struck through.
   - **Artifact**, rendered by its domain pack: code diff with inline comments sent back to the agent, visual diff with accept/deny, spec redline, plan viewer, hypothesis board with citation chips.
   - **Gates**: evidence blocks, rerun and override.
   - **Approvals**: quorum progress and the audit trail.
   - **Timeline**: narrative, compact or raw view.
   - **Trace**: tokens and cost.
   - **Sandbox**: watch the attempt and send it guidance; open its preview (Phase 2). Take control or release is Phase 3 (ADR-0020).
5. **Workflows:** versions, gate statistics, and the autonomy panel with promote, demote and kill switch.
6. **Review queues:** spot audits of auto-approved runs, and LLM-judge calibration.
7. **Insights:**
   - cost per accepted outcome, per kind of task
   - acceptance untouched or after edits, and revert rate
   - minutes of human review
   - approval latency
   - autonomy percentage

```
┌ Needs you (6) ───────────────────────────────────────────────────────────────┐
│ Approvals for you (2)                                                         │
│  ● dev.issue-to-pr  #482 Fix null check in invoice export     low   gates 6/6 │
│    PR #913 · $2.10 · 14m agent · expires in 6d            [Approve] [Diff]    │
│  ● devops.plan-apply  Bump RDS instance class                high  5/6 ⚠1     │
│    needs 2 of {platform} · you + 1 more · escalates in 22h          [Open]    │
│ Questions (1)                                                                 │
│  ? pm.spec  "Should exports include archived invoices?"  · asked 2h ago       │
│ Blocked (3)                                                                   │
│  ✕ gate_failed       #477 fail_to_pass: new test already passes on base       │
│  ⚑ needs_connection  sre.investigate · Sentry not connected        [Connect]  │
│  ⏸ no_capacity       pool=cloud full (4/4)                         [Re-route] │
└───────────────────────────────────────────────────────────────────────────────┘

Run r_8f2c · dev.issue-to-pr v7 · #482 Fix null check in invoice export
awaiting_approval → you (CODEOWNERS /billing) · low · autonomy: shadow · $2.10 · 14m active / 3h wall
triage ✓ ─ plan (skipped: low) ─ implement ✓ (2 attempts) ─ verify ✓ ─ review ● ─ merge ○ ─ live ○
[Decision] [Artifact] [Gates 6/6] [Approvals 0/1] [Timeline] [Trace] [Sandbox]
 required_checks ✓   tests ✓ 412 passed   fail_to_pass ✓ 1 new test (fails on base, passes on head)
 protected_paths ✓   diff_limits ✓ +38/−6 in 2 files   ai_review ⚠ advisory: 1 finding
```

**Notifications**

- Slack and Teams cards for low-tier approvals and questions, with identity and policy re-checked on the server. Windmill's chat buttons skip its own self-approval check, which is exactly the failure to avoid.
- Mobile web push for SRE.
- Outbound webhooks for every state change.

**What we take from T3 Code.** Its React diff panel, timeline rows and approval/input panels, adapted (§7.2).

### 5.11 Stack summary

| Layer | Choice |
|---|---|
| Language | TypeScript for the coordinator, worker, CLI, UI and SDK. One small Go binary, `factory-net`, for everything on the network path: the `tsnet` sidecar, the egress proxy and the git proxy. The egress proxy can build on Stripe's [smokescreen](https://github.com/stripe/smokescreen), an egress proxy written in Go. We write no Rust ourselves; it arrives only in components we adopt (agentgateway, and Rivet's in-box agent if it wins the spike). If we have to write our own in-box driver, it is Go as well. Effect is confined to the vendored T3 packages. |
| Runtime | Bun runs the TypeScript and compiles it into a single-file binary for macOS, Linux and Windows. Claude Code ships the same way ([Bun](https://bun.sh/blog/bun-joins-anthropic)). Code stays runtime-neutral (Hono for HTTP, an adapter for SQLite), and CI also runs on Node LTS, so we keep a way out. **Phase 0 (ADR-0007):** release builds need Bun ≥ 1.4.5; Node 24 is the fallback; tests run under Vitest on Node and under `bun test`; TypeScript 7 with erasable syntax only. |
| Contracts | JSON Schema is the source of truth for config, events and the worker protocol. TypeScript types are generated from it, plus Go types for `factory-net`. A worker in another language could therefore be written later without changing the coordinator. |
| Storage | SQLite locally (`bun:sqlite`, or `node:sqlite` on Node) and Postgres hosted, through a query builder that supports both dialects (e.g. Kysely). CI runs the full suite on both. PGlite is worth evaluating if dialect drift bites. |
| UI | React and Vite, adapting T3 Code's components (§7.2). Design system: [affectUI](https://www.affectui.com/design-system), with tokens as CSS variables in light and dark and components installed through the shadcn CLI. Pro components stay out of the public tree unless their license allows redistribution |
| Blobs | Local filesystem or S3-compatible storage (S3, R2, MinIO), with an option to use the customer's own bucket |
| Policy | CEL, embedded. **Phase 0 (ADR-0008): cel-go compiled to Wasm** behind a typed TS wrapper. It passed 96.6% of the official conformance cases and is the only option with real static type checking; the best TypeScript library passed 66.9% and has no checker. `factory validate` builds each expression's environment from the schemas. Rego through `conftest` |
| MCP | Official MCP SDK auth providers; agentgateway; our broker |
| Identity | Hosted: OIDC/SAML through an SSO vendor. Peers: tailnet `WhoIs` plus factory device keys. Solo: local owner |
| Observability | OpenTelemetry spans per run, stage and tool call (GenAI conventions). Optional export to Langfuse |
| Distribution | A signed, notarized Mac app (Milestone 1c) that bundles the engine. Homebrew or a curl installer for the compiled `factory` binary plus `factory-net`. `npx factory` for people who already have Node. A Docker Compose bundle for coordinator + gateway + optional ARR, and a Helm chart for the hosted service and for customers' Kubernetes |

### 5.12 Self-improvement loop

**Short answer: yes.** The loop is a workflow of its own, `meta.improve`, so its proposals go through gates and approvals like any other work. It never edits the factory directly. Earned autonomy (§5.5) is already a narrow version of this loop; `meta.improve` extends it to the whole configuration.

**What it learns from.** Every signal below is already in the ledger.

| Signal | Typical proposal |
|---|---|
| The same gate-failure fingerprint, again and again, on one kind of task | A Convention record or skill for that profile; a pre-check the agent should run; a `dev` work item to fix a flaky test |
| Review comments (`request_changes`) clustering on one theme | A Convention record; a rubric change for the AI review |
| Edits people made before merging ("merged after edits") | Conventions or skills that would have avoided those edits |
| The same question asked repeatedly (`awaiting_input`) | A Decision record, so the question isn't asked again; or have triage ask it earlier |
| `resources.request` calls for the same skill or tool | Add it to the profile. Remove tools a profile never uses over many runs, to save context |
| Context packs cut off by their token budget | A change to the budget or the pack |
| Cost and time per accepted outcome, by stage and model | A cheaper model or a different harness for a stage |
| The LLM judge disagreeing with people | A rubric change, or keep the judge advisory |
| Reverts or incidents traced to runs | Tighten: a new gate, or a higher risk tier for those paths |

**The workflow**

1. **Mine.** Deterministic, with no LLM. It runs weekly, or when a threshold trips, such as the same fingerprint five times in seven days. It produces findings with counts and links to the runs behind them.
2. **Propose.** A read-only agent writes at most three proposals. Each is **one small change**, with its evidence, a hypothesis and the metric it should move. Keeping to one change per proposal means its effect can be measured.
3. **Evaluate.** A replay-eval gate (§5.5) runs the candidate config and the current config on a held-out set of resolved ledger cases, plus any benchmark suites, with the same models. It passes only if the target metric improves beyond noise and nothing else regresses beyond tolerance. The confirm-on-fresh-data rule from §4.1 applies.
4. **Approve.** Always a person: the CODEOWNERS of `.factory/`. Never auto-approved.
5. **Apply.** The PR merges, and new runs pick up the new config version.
6. **Watch.** A `verify_live` stage compares the next N runs with the period before. If they're worse, it opens a revert PR.

**Guardrails**

- **No loosening.** A `no_loosening` policy gate compares the effective config before and after the change. It rejects any proposal that:
  - lowers an enforcement level or removes a gate
  - reduces approvers
  - widens egress or tool allowlists
  - raises a budget

  The loop can mention such an idea in its report for people to consider, but can't propose it as a change.
- **It doesn't grade its own homework.** The mining queries, the eval set and the eval harness are protected paths. The eval cases are held out, and the proposer never sees them.
- **A basket of metrics, not one number:** acceptance, revert rate, minutes of review and cost. Otherwise the loop could "improve" by, say, routing away hard tasks.
- **Rejections are remembered.** A rejected proposal becomes a Decision record with the reason, and the same change isn't proposed again for a cooldown period.
- **Lowest risk first:**
  1. context records
  2. profile resources
  3. the model or harness for each stage
  4. gate parameters
  5. the workflow's structure

  Phase 4 starts with the first three.

**Compared with Warp.** Warp's self-improvement opens PRs against code or the factory definition once scorer failures pile up: 25 by default, or when the oldest is seven days old. And "you cannot choose which agents or failures it processes" ([Warp](https://docs.warp.dev/factories/measure-and-improve/self-improvement/)). Ours differs in four ways:

- it learns from every signal above, not just LLM scorer failures
- it proves the change on a replay eval before anyone reviews it
- it watches the change's effect after merging
- it can't loosen policy

**For the proposal step,** reflective optimizers fit rubric and prompt changes. GEPA revises prompts from traces of past runs, and its authors report it beating GRPO, a reinforcement learning method, with up to 35× fewer rollouts ([GEPA](https://arxiv.org/abs/2507.19457)).

---

## 6. Deployment modes and tradeoffs

| Concern | Solo (one process) | Team on peers (VPN) | Hosted | Hybrid: hosted control plane, your workers |
|---|---|---|---|---|
| Setup | `factory init && factory up` | One coordinator peer, plus a worker on each machine | Sign up, install the GitHub App | Hosted signup plus `factory-worker` on your VMs |
| Where code and transcripts live | Your machine | Your machines | Our cloud (or your bucket) | Code stays on your workers; transcripts in your bucket |
| Incoming webhooks | Polling or relay | Polling, relay or Funnel | Native | Native |
| Availability | Only while the laptop is awake | While the coordinator peer is up | Our SLO | Our SLO for control; yours for compute |
| Approving from a phone | Only on the tailnet | Tailnet | Anywhere | Anywhere |
| Identity | Local owner | Tailnet `WhoIs` / device keys | SSO, SCIM later | SSO |
| Secrets | OS keychain | Coordinator, encrypted | Per-tenant KMS | Per-tenant KMS; nothing reaches the sandbox |
| Compute cost | Yours; local Docker is free | Yours | Pass-through or our pools | Yours |
| Scale ceiling | A few concurrent runs | Tens of concurrent runs per coordinator (estimate) | Horizontal | Horizontal control, your capacity |
| Who runs it | You (upgrades, backups) | You | Us | Us for control, you for workers |
| Compliance | Data never leaves | Same | Needs SOC 2 from us | Narrower scope |
| Offline | Works, except intake from SaaS | Workers continue on held leases | No | Workers continue on held leases |

**Guidance**

- **Solo developers:** start solo. Use local Docker, plus a cloud provider key for parallel runs.
- **2–10 people:** use peers with an always-on coordinator, or go hybrid if you want to approve from a phone and get webhooks without running anything.
- **Growing startups with SSO or audit needs:** hosted or hybrid.

`factory export` and `factory import` move the full event history between modes. It is one event format, so a team can grow from peers to hosted without losing its ledger.

**What hosted adds:**

- multi-tenant Postgres with row-level security
- hosted worker pools on two or more providers
- bring-your-own provider accounts (your E2B or Modal keys)
- SSO and audit export
- hosted ARR, either per tenant or with namespaces (open question)
- the webhook relay

---

## 7. Evaluations of the repos

### 7.1 withnative/native: borrow the ideas, don't adopt it

The notes record what native verifiably does today, read from code at commit `c4edccf` (2026-11-18) without running it ([native_evaluation.md](../research_notes/Software%20factory%20architecture%20plan/native_evaluation.md)).

**What it is**

- An AGPL-3.0 Rust engine, about 1.2M lines.
- A "source-inspection snapshot" of a private upstream: issues and PRs are disabled, and there are no releases.
- One committer, and 178 stars.
- The schema went from v50 to v94 in about 11 weeks, and a "v2" engine rewrite is underway.

**What it ships**

- `mcp-stdio`, an MCP server over stdio backed by a local SQLite file.
- A `native` CLI.
- `native connect`, which registers the server with Claude Code and Codex only.

**Context features**

- A typed record graph: 11 fixed types, with relations such as `supersedes`, `depends_on` and `blocks`.
- Stored as an append-only event log with rebuildable projections and point-in-time reads.
- Retrieval by full-text search, structured queries and read-only SQL, with results always bounded.
- No semantic search; the embedding hook does nothing in v1.
- No automatic capture.
- A "lean" default of 9 MCP tools.

**Coordination features**

- Run keys are labels with no authentication.
- `set_intent` returns a briefing on overlapping claims.
- `start_work` makes atomic claims, but claims "do not expire and are not auto-released" ([coordination.md L15](https://github.com/withnative/native/blob/c4edccfba9c93deebf417b20e0db4a409cb1a828/src/mcp/guides/coordination.md#L15)).
- Messages can carry expectations satisfied only by a durable record, including "blocked until a human writes a Decision".
- No task queue, no leases, no file reservations.

**Sync and networking**

- "Do not place the database on a shared filesystem or launch multiple writers," and "another machine cannot connect to this stdio process over the network" ([SELF_HOSTING.md L64-66](https://github.com/withnative/native/blob/c4edccfba9c93deebf417b20e0db4a409cb1a828/SELF_HOSTING.md#L64-L66)).
- Team mode makes hosted Native "the canonical authority" ([local-standby.md L3-6](https://github.com/withnative/native/blob/c4edccfba9c93deebf417b20e0db4a409cb1a828/docs/local-standby.md#L3-L6)).
- The Postgres backend is a "spike."
- **Nothing in the public code lets peers sync over Tailscale or WireGuard without Native's cloud.**

**Security**

- A strong per-record permission model with a 261-operation test matrix.
- In local mode, though, permissions are "advisory at the process boundary."
- No encryption at rest.

**Fit**

| Need | native today | We build |
|---|---|---|
| Team context sharing | Only through their closed hosted preview | Networked multi-writer service, membership, auth (§5.8) |
| Coordination across peers over VPN | Missing: stdio only, one writer, claims never expire | Leased claims, path reservations, dispatch, transport (§5.8, §5.9) |
| Hosted + local | Local, single owner | Both (§6) |
| Selective context per task | Good on one machine; no semantic search | Context pack assembler, embeddings later |
| Run tracking | Run keys with no authentication | Authoritative runs linked to sandboxes, artifacts and gates |
| Gates and approvals | Only a pattern | Gate engine, approvals (§2, §5.5) |
| Non-code work | Record types are neutral | Domain packs (§4) |

**Why not adopt:**

- AGPL §13 would apply if we modify it and serve it over a network.
- Bus factor of one, behind a private upstream.
- Its schema churns heavily.
- Every team feature depends on a closed service we can't inspect.
- Its "40x fewer tokens" claim is self-run on 40 questions, so treat it as a hypothesis.

**Borrow:**

1. An event log with replayable projections and as-of reads.
2. Typed `supersedes`/`depends_on` relations.
3. Run key plus parent lineage, and an intent briefing.
4. Atomic claims, to which we add leases and heartbeats.
5. Expectations satisfied only by durable evidence.
6. "Blocked until a human Decision" as an approval primitive.
7. Writes guarded by revision digests.
8. A lean MCP surface with a describe/call pair.
9. Read-only SQL over curated tables as a retrieval tool.

**Look again** if native publishes a self-hostable, networked team server with authentication and tagged releases.

**Alternatives checked**

- **beads** (`gastownhall/beads`, MIT, about 28.9k stars): the best peer-friendly task graph. Dolt-backed, with git push/pull sync and atomic `--claim`. Possible later as an _intake bridge_, not as our store.
- **mcp_agent_mail:** has file-reservation leases. Its license is "MIT with OpenAI/Anthropic Rider," which grants no rights to those companies or anyone acting for them, so avoid it for Claude- or Codex-based agents.
- **mem0, Letta, Graphiti/Zep:** memory layers that don't coordinate agents.

### 7.2 pingdotgg/t3code: mine it, don't build on its server

Read at commit `f9b19a7` (2026-11-21). MIT license, about 70k stars, version 0.1.11, 1,000–1,800 commits a week ([t3code_review.md](../research_notes/Software%20factory%20architecture%20plan/t3code_review.md)).

**Architecture**

- Built throughout on Effect 4.
- A real common provider interface, `ProviderAdapterV2`, with an explicit capability matrix.
- Event-sourced orchestration, with commands, events, projections and outbox in one SQLite transaction.
- An MCP server of about 100 tools at `/mcp`:
  - each agent session gets a hashed, expiring token
  - a child agent can't get more scope than its parent
  - a built-in OAuth/PKCE server lets outside agents connect
- `delegate_task`, worktree strategies, PR and CI tools, and scheduled tasks with signed, deduplicated webhooks.
- Linked environments: one machine calls another's `/mcp` as an OAuth client, over a LAN, Tailscale or T3 Connect.

**What it lacks for a team factory:**

- users, tenancy or role-based access control (still an open request)
- a sandbox abstraction on main
- gates, or approvals beyond tool-permission prompts. Its docs say not to fake approvals inside T3, because "T3's check is weaker than the agent's own enforcement" ([adding-a-provider.md](https://github.com/pingdotgg/t3code/blob/f9b19a7f855b7e10f057cab6b4bc17ea43188623/docs/internals/adding-a-provider.md#L28-L33))
- durable multi-step workflows
- typed work items
- budgets

| T3 Code module | Verdict | What we use it for | Effort |
|---|---|---|---|
| `packages/effect-codex-app-server`, `packages/effect-acp` (protocol clients generated from upstream schemas; depend only on `effect`) | **Reuse: copy into our repo at a pinned SHA** | Codex app-server driver and ACP agents, if the exec or Rivet driver lacks features | S |
| `packages/provider-core` (`ProviderAdapterV2`, `ProviderHost`, usage limits, MCP session helpers) | **Adapt** | The shape of our `HarnessDriver` contract and capability flags | M |
| `packages/contracts` (subset: capabilities, runtime requests, turn items, scheduled-task triggers, orchestrator MCP input/output) | **Adapt** | Normalized event schema; intake trigger and filter schema; `submit` output schema | M |
| Replay testkit and 106 recorded-transcript fixtures | **Adapt** | Conformance suite for harness drivers | M |
| `packages/provider-{acp,opencode,pi,cursor,…}` | **Adapt as needed** | Extra harnesses after Phase 2 | S–M each |
| Claude and Codex adapters in `apps/server` (15k and 9k lines, about 40 server-internal imports) | **Adapt (hard), only if the spike requires** | Highest fidelity: steering, fork, rollback | L |
| `packages/source-control-*` (GitHub, GitLab, Bitbucket, Azure DevOps, Forgejo) and `issue-tracker-linear` | **Adapt** | Self-managed forges and trackers (a gap in Warp), Phase 3–5 | M |
| `packages/secret-provider-onepassword` | **Adapt** | Optional secrets backend | S |
| Orchestrator, EventSink, outbox, projections | **Copy the design** | Our interpreter's transaction and outbox pattern (§5.2) | — |
| Orchestrator MCP server and its auth (per-session hashed tokens, child no wider than parent, DPoP, PKCE) | **Copy the design; adapt the schemas** | Factory MCP (§5.8) | M |
| Linked environments, `packages/tailscale`, `packages/ssh` | **Copy the design** | Peer and SSH patterns (§5.9) | — |
| Web UI components (diff panel, timeline rows, approval/input panels, connection supervisor) | **Adapt selectively** | Run detail screens | M per component |
| SQLite persistence and the 116 migrations | **Avoid** | The schema is chat-shaped, and hosted mode needs Postgres | — |
| Electron desktop, Expo mobile, T3 Connect relay | **Avoid** (their code; our own Mac app is §5.10, Milestone 1c) | — | — |

**Risks**

- CONTRIBUTING is "explicitly NOT INTERESTED" in outside feature PRs and auto-closes new providers, architecture changes and auth methods ([CONTRIBUTING.md](https://github.com/pingdotgg/t3code/blob/f9b19a7f855b7e10f057cab6b4bc17ea43188623/CONTRIBUTING.md#L8-L30)). Anything we copy becomes a permanent fork.
- Heavy churn: `Orchestrator.ts` had 214 commits in 30 days.
- All packages are private and depend on Effect.

**Policy:** copy code at pinned SHAs, keep a `THIRD_PARTY.md` with provenance, and never track main.

**Complementary, not competing.** T3 Code is where many developers will sit. Our factory MCP (§5.8) lets a T3 Code session claim factory work and submit it to our gates.

### 7.3 AgenticResourceRegistry: how we use it

**What it gives us** ([agent_registries_standards.md](../research_notes/Software%20factories%20for%20small%20startups/agent_registries_standards.md); [mcp_auth_skills_arr.md](../research_notes/Software%20factory%20architecture%20plan/mcp_auth_skills_arr.md)):

- **Versioned agent bundles** of five component kinds: MCP server, skill, hook, prompt and sandbox.
- **Locks pinned by digest**, plus `--strict` installs that refuse mismatches.
- **Permanent, digest-addressed artifacts.**
- **Rendering on the server** for 10 harnesses.
- **ARD search across all component kinds.**
- **Review and publish gates, SSO, SCIM and audit logs** in the open-source edition.
- **Apache-2.0 license.** v1.17.1 shipped 2026-11-11.

**What we build around it**

| ARR gap | Our answer | Upstream? |
|---|---|---|
| No API keys or service accounts (CI gets a 60-minute JWT) | Broker mints short-lived bot tokens; we call from the control plane only | Contribute service accounts |
| MCP secrets passed to `pull` are sent to the server | Never pass secrets; publish MCP components as gateway URLs | Propose secret references |
| No policy mapping tasks to resources | TaskProfile catalog in `.factory/profiles/`, changed only by PR | — |
| No ephemeral per-run composition | Pinned bundle per profile, plus approved text skills from search | — |
| No offline mirror; pulls aren't atomic | Content-addressed mirror; stage, verify, then copy | — |
| No signing | Optional Sigstore attestations on mirrored artifacts | Propose |
| Approval "is not a security audit or proof of effectiveness"; a race between inspection and approval | Our own review plus replay evals per profile change | Report the race |
| Telemetry hooks would need ARR's 30-day token in the sandbox | Export redacted transcripts after the run | — |
| Plain Agent Skills (just `name` + `description`) still "Planned" | Git-catalog backend accepts them | Contribute |

**Maturity caveat.** In eight months ARR renamed (from Observal), relicensed and moved GitHub orgs twice. Weekly commits fell from 170 to 29 in early November. That is why it sits behind `ResourceResolver`, with a git-catalog backend and a mirror.

### 7.4 Other patterns worth borrowing

| Pattern | Source | Where we use it |
|---|---|---|
| Agent job read-only; writes through separately permissioned "safe outputs" | [GitHub Agentic Workflows](https://github.github.com/gh-aw/reference/safe-outputs/) | Effectors (§2, §5.5) |
| Requester can't approve; CI on agent PRs needs human approval | [GitHub Copilot cloud agent](https://docs.github.com/en/copilot/concepts/agents/cloud-agent/risks-and-mitigations) | Separation of duties (§2.3) |
| CI capped at two rounds; pre-warmed dev boxes; each agent gets a small tool subset | Stripe Minions (prior report) | `max_gate_retries: 2`; warm pools; profiles |
| Approval policies as Rego; `warn` disables autodeploy; confirmed runs can't be canceled | [Spacelift](https://docs.spacelift.io/concepts/policy/approval-policy) | Gate enforcement levels; `applying` state |
| "Base unchanged since plan"; plan/apply locks | [Atlantis](https://www.runatlantis.io/docs/locking.html) | DevOps pack preconditions |
| Required reviewers, preventing self-review, deployment protection rules | [GitHub Environments](https://docs.github.com/en/actions/reference/workflows-and-actions/deployments-and-environments) | Approval policy model |
| Status derived from events; app actor alongside a human owner | Linear agent sessions | State machine; bot identity |
| Shadow mode; keyboard inbox; spend caps per automation | Devin | Autonomy modes; Inbox; budgets |
| Inbox sections as saved, shareable queries | Graphite | Inbox |
| Automerge by update type and stability days | [Renovate](https://docs.renovatebot.com/merge-confidence/) | Earned-autonomy precedent |
| Workers that pull work; outbound-only; leases renewed on poll | GitHub/Buildkite runners, Coder, Warp `oz-agent-worker`, Claude Code runners | `factory-worker` (§5.3) |
| Credentials injected at the egress boundary | Vercel Sandbox, E2B `Secret.fill`, Anthropic's git proxy | Egress and git proxy (§5.6) |
| Config as code, atomic apply, run pinning, per-stage harness, scorers, benchmarks, self-improvement PRs | [Warp Factories](https://docs.warp.dev/factories/factory-as-code/) | Parity items (§8) |
| Checks fail closed when a required check is missing; verifier proves the new test fails without the change | [addyosmani/factory](https://github.com/addyosmani/factory) | `required_checks`, `fail_to_pass` |
| A "human-authored perimeter" agents can't touch | [coleam00/dark-factory-experiment](https://github.com/coleam00/dark-factory-experiment) | Protected paths include `.factory/` |
| Retrieving tools before selection; deferred tools; code mode | RAG-MCP; [Anthropic](https://www.anthropic.com/engineering/advanced-tool-use); [Cloudflare](https://blog.cloudflare.com/code-mode-mcp/) | Context budget layers (§5.7) |
| `[NEEDS CLARIFICATION]` markers; constitution gates | [Spec Kit](https://github.com/github/spec-kit/blob/main/spec-driven.md) | PM pack gates |
| No guardrail means recommend-only; Ask/Deny per action and tag | [Datadog Bits AI](https://docs.datadoghq.com/bits_ai/bits_remediation/guardrails.md) | SRE pack defaults |

---

## 8. Warp Factories parity map

The baseline is the Warp Factories feature inventory compiled on 2026-11-21 ([warp_parity_baseline.md](../research_notes/Software%20factory%20architecture%20plan/warp_parity_baseline.md)). Factories is still Early Access, and the Blueprint layer still carries unresolved "VERIFY" markers in Warp's docs source.

| Area | Warp today | We ship (phase) | Meaningfully better |
|---|---|---|---|
| Definition | `factory.yaml` file tree at `v1alpha1`; atomic apply; runs pinned; the validator needs network | `.factory/` with JSON Schema, offline `validate`, `plan` diff, run pinning (P1); `factory apply`, `factory pack`, `factory.lock` and frozen `v1beta1` (P3) | Offline validation; `simulate`; a stable `v1` with migrations |
| Triggers | About 25 GitHub events, Slack, Linear _or_ Jira, Teams, GitLab, Azure DevOps, cron, signed webhooks. No dedupe. Unlabeled assignments silently dropped | GitHub, cron, API (P1); Slack, Linear, Sentry, PagerDuty, webhooks (P2); GitHub comment commands, GitLab, Bitbucket (P3); Jira, Azure DevOps, Teams (P5) | Every event logged with its match reason, plus replay; dedupe; Linear _and_ Jira; self-managed forges |
| Orchestration | Foreman plus workers. Blueprint transitions "are not Boolean expressions evaluated by a rules engine" ([Blueprints](https://docs.warp.dev/factories/blueprints/)). Only idle and setup timeouts | Declarative stage graph with CEL conditions, revision loops, retries, timeouts, budgets (P1); `spawn` and parallel `fanout` (P2); `loop` and `wait` stages (P4) | LLM classifies, rules route; limits declared rather than implied |
| Execution | Warp-hosted Linux Docker, macOS and Windows VMs. Egress allowlist off by default. Self-hosted workers are Enterprise-only and still pay the platform fee | Docker/Podman, SSH VM (P1); pools and routing (P2); first cloud microVM provider (E2B/Vercel) and hosted pools (P3); Kubernetes (P5); macOS (P5) | Bring your own compute on every plan, no platform fee; default-deny egress; no credentials in the sandbox |
| Harnesses | Warp Agent, Claude Code, Codex, Pi, set per worker. Third-party ones need the Scale plan and API keys | Claude Code, Codex (P1); OpenCode, Pi (P2); Gemini CLI and any ACP agent (P3) | Every harness on every plan; harness chosen per stage |
| Skills and MCP | SKILL.md factory-wide or per worker, with pinned external skills. MCP over stdio or HTTP with pre-authorized OAuth. No per-tool allowlist | Pinned skills from the git catalog or ARR, with harness-level tool allowlists (P1); per-task ARR resolution, a gateway enforcing tool allowlists, per-requester OAuth, preflight checks (P2); mid-run `resources.request` (P3) | Minimal context per task; allowlists enforced outside the harness |
| Verification | LLM scorers on a 10% sample of completed runs, label only. Benchmarks (Early Access). Self-improvement PRs. The default worker reviews itself, and review "is advisory" | Deterministic, fail-closed gates in a verifier sandbox, plus an advisory independent judge (P1); replay evals and judge calibration (P4); self-improvement as a gated workflow, with a replay eval before the PR and a watch after merging (P4) | Gates block; `fail_to_pass`; judges calibrated against people; self-improvement that is evaluated before review and can't loosen policy |
| Human in the loop | Spec approval, questions, merge (through branch protection). Personal "Waiting on you". Gates have no approver field | Approval stages with resolvers, separation of duties and hash binding (P1); quorum, timeout ladder, Slack and mobile (P2) | A team-wide Inbox; approvals defined as policy |
| Outputs | PRs, multi-repo PRs (not atomic), thread replies, screenshots and video. No outbound run webhooks | PR, comment, merge effectors (P1); thread replies and outbound webhooks (P2); coordinated multi-repo changes (P4) | Effectors kept separate from agents |
| Observability | Runs page with timeline, cost, child runs and transcripts. PR-only dashboard (Autonomy, cycle time, cost per PR) | Run detail with stage rail, gates, evidence, approvals, timeline, trace and cost; Insights from the ledger (P1); `humanReviewMs` populated (P3) | Cost per accepted outcome by kind of task; review minutes; works across domains |
| API, SDK, CLI | REST, Python and TS SDKs, `oz` CLI. Factory MCP for local agents with no scopes and no locking | CLI and REST (P1); scoped factory MCP with leased claims on loopback (P2); TS SDK and off-host Factory MCP route (P3) | Developers' own sessions submit into the same gates |
| Team and security | Roles Enterprise-only; SAML on Scale; Analytics API is the only audit trail | Roles and separation of duties on every plan (P2); SSO and audit export (P3) | The event log is the audit trail |
| Deployment | Control plane hosted only | Laptop (P1), peers (P2), hosted and hybrid (P3) | Same product local and hosted |
| Non-code | Engineering-first; incident recipe is read-only; metrics PR-only | SRE and DevOps packs (P4), then PM and design | Domain-neutral core |
| Pricing | Start $0, Scale $250/mo, plus $3.00–3.50 per agent-hour even with your own keys and compute | Business decision (§10). Proposed: no fee on customer-owned compute | — |

**Compared with LightSprint** (reviewed 2026-11-25 from lightsprint.ai; a YC company from 2026, cloud-only). It is a shared workspace where PMs, designers and ops request changes in plain language from Slack, Linear or Jira; cloud agents (Claude Code, Codex, Cursor) build each change in a sandbox with a live preview; engineers approve the PR on GitHub. Its "merge readiness" is an AI score whose blocking behaviour the site doesn't state; it has no declarative configuration in the repo, no local or self-hosted mode, and no desktop app or CLI on the pages read. We adopt:

| Idea | Where it lands |
|---|---|
| **Plan review before code:** a codebase-aware plan the team comments on and approves before implementation | Milestone 1b: the `plan` stage's artifact gets its own screen, with comments sent back to the agent and approval bound to the plan's hash |
| **One clear readiness answer** | Milestone 1b: "Ready to merge" or "Blocked by `protected_paths`" at the top of the evidence card and the check run, derived from the gates. Not a score: gates stay the authority |
| **Undo is one click** | Milestone 1b: a `revert` effector for a merged change, approved like any other effect, feeding the ledger's `reverted` outcome |
| **Cost per change, shown up front** | Milestone 1b: the run's budget and an estimate next to the model choice; actual cost on the card |
| **A live preview per task** (with a branched database when needed) | Phase 2: preview URLs during an attempt's lease (`exposedPorts`); Phase 3: on-demand review previews and database branches (ADR-0020) |
| **Join a running agent and steer it** | Phase 2: watching live harness events and sending guidance turns in the Sandbox tab; Phase 3: take control / release (ADR-0020) |
| **Non-engineers request work** | Milestone 1b: the web app's New work item form, written for people who don't read diffs; plan review is their main screen |

Not adopted: an AI "merge readiness" score as the decision. A judge stays advisory until calibrated (§5.5).

**Compared with piomin/ai-software-factory** (reviewed 2026-11-25 at commit `bb97dd31`; no license, so ideas only, no code). It is a Kubernetes/OpenShift factory:
- **Triggers:** Tekton pipelines start from GitHub App webhooks on new issues, `@ai` comments and PR reviews, plus an hourly scan of `requirements` issues.
- **Agent:** OpenCode, running against Qwen on vLLM inside the cluster.
- **Loop:** it plans, posts the plan as a comment, implements, and runs the build, sending a red build back to the agent at most three times.
- **Result:** a draft PR on a red build, or auto-merge on a green one.

We already cover these more safely:
- **Verification runs in a fresh verifier, not the agent's own pod.** The tests are protected by `fail_to_pass` and `protected_paths`, not by an instruction to the agent.
- **A red build blocks** instead of producing a PR.
- **Approvals bind to the head SHA,** instead of relying on branch protection.
- **State is the event log,** not a compressed comment on GitHub.
- **Credentials and egress are enforced outside the sandbox.** Theirs holds a write-capable token during planning, with command denylists and open egress.

We adopt:

| Idea | Where it lands |
|---|---|
| **Every review remark gets an answer:** the agent sees inline comments (with `path:line`) and comment-only reviews, and replies to each one, either with a change or a reason for not making it | Milestone 1b: the GitHub review bridge collects inline comments; the implement agent writes a review response that is posted with `github.comment` |
| **The issue shows the run's status:** one comment per run, updated in place: triaged, a plan waiting for approval, a question, blocked by a named gate and what to do next, the PR | Milestone 1b: an outbox comment kept current through its hidden marker, written for people who can't see the local web app |
| **A cap on concurrent runs**, so labelling ten issues doesn't start ten sandboxes on a laptop, with queued time not counted against the run's time limit | Milestone 1b: per-pool and global concurrency in the scheduler |
| **Agents write their output early** (a first draft, then the final version), so stopping at a turn or budget limit still leaves a result | Milestone 1b: the default agents' instructions |
| **Requirements broken into ordered tasks:** an agent proposes tasks with dependencies; code checks them (schema, no cycles, a cap) before creating any; a task starts only when the ones it depends on have merged (not merely closed); child runs keep the parent's requester and risk floor | Phase 2: the `spawn` stage and fan-out partitions |
| **Comment commands:** a comment from an admitted requester on an issue or PR becomes guidance for the open run, or a new work item | Phase 3 Wave 1 *(missed in Phase 2; see [docs/phase-3/plan.md](phase-3/plan.md))* |

Not adopted: auto-merge on a green build without a person, and running small local models for implementation. Local models could fit triage first, if we route to them.

**Parity later:** scorers on a schedule, model routers, browser and computer-use verification, macOS and Windows runners, pre-warmed pools and snapshots, cloud identity federation (AWS/GCP), SCIM, analytics API.

**Deliberately skip:**

- building our own coding agent or terminal
- reselling inference by default
- a per-agent-hour fee on customer compute
- a hosted macOS fleet at launch
- Warp's limits: Linear-_or_-Jira, mandatory per-requester account linking for intake, silent label routing

---

## 9. Phased build plan

The durations assume about three engineers through Phase 2 and four to five after that. They are our estimates. Each phase ends with exit criteria, not a date.

### Phase 0: contracts and spikes (2–3 weeks) — *built (2026-11-24); live checks & v1beta1 freeze still open*

- **Schemas:** v1beta1 JSON Schemas for `factory.yaml`, WorkflowTemplate, Gate, ApprovalPolicy, Runner, TaskProfile, and the event catalog.
- **Skeleton:** event store, reducer, outbox and timers on SQLite and Postgres, with property tests for replay determinism.
- **Spikes, each ending in a go/no-go decision record:**
  1. **Harness driver:** Rivet Sandbox Agent vs the thin exec driver vs adapted T3 adapters, for Claude Code and Codex in Docker. Measure event fidelity, resume after the box is destroyed, and usage reporting.
  2. **Harness isolation:** does `--setting-sources user` really suppress repo `CLAUDE.md`, hooks and `.mcp.json`? Does a throwaway `HOME` work for Codex and OpenCode? Is the `system/init` check reliable? (Still unverified against live CLIs.)
  3. **ARR:** self-host it, publish two profile bundles, render with `pull --strict --output json` for both harnesses, measure its footprint, and test whether one ARR can serve many tenants.
  4. **Sandboxes:** Docker, SSH and E2B (or Vercel) through our interface. Decide build vs ComputeSDK for each adapter. Test rehydrating through git. *(Cloud microVM provider deferred to Phase 3.)*
  5. **Networking:** `tsnet` sidecar plus `WhoIs` identity. Headscale `ControlURL`.
  6. **Gateway:** agentgateway CEL tool filtering plus a prototype of our broker's token exchange.
  7. **Runtime:** a Bun-compiled binary running SQLite, Hono and one sandbox provider's SDK on macOS and Linux; the same suite on Node LTS; a TypeScript CEL library against the official conformance suite.

**Exit:** decision records written (`docs/decisions/0001`–`0009`); `phase0:e2e` 15/15 passed. **Still open:** `v1beta1` freeze waits on the `$id` domain decision; ADR-0001 (L1–L6) and ADR-0002 (C1–C4) live checks remain unrun.

### Phase 1: solo factory, release 0.1 (8 weeks) — *code built on fixtures (PRs #2–#18); live checks, 1c signing & dogfooding still open*

**Milestone 1a, "Verify", ships first (weeks 1–3 of Phase 1)**

- Gate engine with: `required_checks`, `command`, `fail_to_pass`, `protected_paths`, `diff_limits`, `dedupe`, `secret_scan`, and an advisory `llm_judge`.
- A verifier sandbox (local Docker).
- An evidence card as a GitHub check run.
- Run ledger and Insights v0: acceptance and cost per kind of task.
- Works on PRs from _any_ agent, matched by label or bot author.
- Runs from `factory up` on a laptop, or as a GitHub Action (`factory gate run --pr N`) with ledger records uploaded as artifacts and importable later. *(Action-only PR close/merge resolution, `factory gate resolve`, carried to Phase 3.)*

**Milestone 1c, the Mac app** (Revision 4; runs alongside 1b)

- A native macOS shell around the same web UI. **ADR-0010 chose Electrobun 2.0.7** (Bun main process, the system WebKit; 92 MB installed against Electron's 252 MB), with conditions: notification clicks through a small FFI delegate until Electrobun reports them, launch at login through SMAppService, signing and notarization tested with the owner's Developer ID, every screen checked in WebKit, and the shipped binaries' licenses confirmed. Electron is the fallback, then Swift. The engine runs as a supervised `factory up` sidecar.
- Menu-bar icon with the "Needs you" count; native notifications for approvals, questions and blocked runs; a window hosting the web UI; deep links to a run.
- Runs and supervises `factory up` (start at login, restart on crash, logs); GitHub App credentials in the Keychain.
- **Not yet done (carried to Phase 3 Wave 0/1):** Developer ID signing, notarization, Gatekeeper verification, auto-update feed, confirming Electrobun/Hutch shipped binary licenses in `THIRD_PARTY.md`, real click & login-item tests, and **team-mode support** (currently `apps/mac` assumes solo unauthenticated loopback HTTP and breaks after `factory team init`).

**Milestone 1b, solo vertical slice**

- `factory init`:
  - detects the stack, devcontainer, and test/lint/typecheck commands
  - writes `.factory/` with the default workflow
  - creates a GitHub App through the manifest flow
- `factory up`: one process running coordinator, worker and UI on localhost.
- `factory validate`, `simulate` and `replay`.
- Workflows that `extends:` a pack template; `factory plan` and `factory explain` (§3.3).
- Intake: GitHub label or assignment (polling by default), the UI's "New work item", and cron.
- The full `dev.issue-to-pr` workflow (§3), with approvals in the UI and through GitHub review.
- Sandboxes: Docker/Podman and SSH VM. *(One cloud microVM provider deferred to Phase 3.)*
- Harnesses: Claude Code and Codex.
- Effectors: open PR, comment and merge with the bot identity, through the git proxy (branch-prefix enforcement).
- Resources: the git-catalog resolver, ARR pinned bundles optional, and harness-level tool allowlists.
- UI: Inbox, Runs, Run detail (Artifact diff, Gates, Approvals, Timeline, Trace), and a read-only Workflows view.
- Plan review as its own screen (comments to the agent, approval bound to the plan's hash); a readiness headline on the evidence card; a one-click `revert` effector for merged changes (§8, from LightSprint).
- Budgets per run, with a cost estimate shown before the run starts. OpenTelemetry spans.

**Exit (engineering complete on fixtures; live & release exit unmet):**

- Red-team suite (51 Docker attacks) passes on Node and Bun in CI.
- **Unmet:** 1a live verification on a real repo; first live Claude Code & Codex runs; 2 weeks / 50+ dogfooding runs on this repo (`.factory/` agent workflow and example GH Actions remain inert); `v0.1.0` untagged/unpublished.

### Phase 2: team on peer machines, release 0.2 (8 weeks) — *code built on fixtures (PRs #19–#22 merged, PR #23 ready); live checks & pilot still open*

- **Coordinator and workers:**
  - split into separate processes (`factory up --serve-workers`, `factory worker`, `factory replica`)
  - leases with heartbeats and fenced RPCs (`WorkerService`)
  - single coordinator writer with hash-chained commit log and read-only trusted replicas on peers (ADR-0013, ADR-0014, ADR-0018)
  - ~~`coordinator promote`~~ *(deferred to Phase 3)*
- **Network:**
  - Tailscale detection plus `WhoIs` identity
  - the `tsnet` sidecar, which also works with Headscale
  - the webhook relay library (`packages/relay`, plaintext store-and-forward per ADR-0017; `factory relay serve` CLI command and encryption/hosting carried to Phase 3)
  - Slack Socket Mode
- **People:**
  - users and roles (admin, maintainer, requester, approver, viewer)
  - separation of duties enforced
  - CODEOWNERS, team and static resolvers
  - approval quorum and timeout ladder
  - Slack approval cards for low tier, and mobile web push
- **Intake:** Slack, Linear (`actor=app`), Sentry and PagerDuty webhooks. *(GitHub issue/PR comment commands missed; carried to Phase 3.)*
- **Credentials and MCP:**
  - the broker
  - agentgateway with run JWTs and `tools/list` filtering
  - the egress proxy, default-deny
  - CIMD/PKCE onboarding for connections
  - preflight checks and `needs_connection`
- **ARR per task:**
  - the profile catalog and classifier
  - pinned bundles with fail-closed lock checks
  - the content-addressed mirror
  - text-skill search within policy
- **Team context service v1:** records, relations, context packs, intent briefing, path reservations. *(Restricted context records/artifacts and tombstoning carried to Phase 3.)*
- **Preview environments:** a preview URL per run during the attempt's lease; watching live events and sending guidance turns (§8, ADR-0020). *(Take control and on-demand review previews deferred to Phase 3.)*
- **Several agents on one task** (§5.8): `fanout` (independent, blackboard or partitioned), the `integrate` stage, and `spawn` with dependency ordering.
- **Team policy floors** on the coordinator (§3.3, ADR-0019).
- **Artifact sync to peers** (§2.5): manifests travel with the event stream; bytes are fetched on first view.
- **Self-improvement, step 1:** a weekly findings report mined from the ledger (`factory findings`). No agent, and no changes.
- **Factory MCP** with scoped session tokens and leased claims on loopback, so developers' own sessions can submit to gates. *(Off-host route, `ask`, `propose_action`, `resources.request` and TS SDK carried to Phase 3.)*
- **Budgets** per workflow, group, repo and team. Outbound webhooks. OpenCode and Pi harnesses. *(Gemini CLI harness carried to Phase 3.)*

**Exit (fixture evidence ready in PR #23; live checks & pilot unmet):**

- **Fixture evidence complete (PR #23):** credential custody matrix (`docs/phase-2/exit-credentials.md`, 34 × 12) and cross-process recovery matrix (`docs/phase-2/exit-recovery.md`, EXIT-R1 to EXIT-R4 fixed); CI sharded with headroom.
- **Unmet:** PR #23 merge; Slack app reinstall (`channels:history`, `groups:history`, `im:history`); all live checks (two machines on a tailnet, hosted Tailscale enrollment, Slack/Linear/Sentry/PagerDuty/OAuth live runs, OpenCode/Pi live checks, native Linux/rootless Docker, SSH preview `PermitOpen`); 3–5 design-partner teams running on peers for 4 weeks; `packages/cli/package.json` still `0.1.0`.

### Phase 3: stabilization, peer resilience, and hosted beta (10–12 weeks)

Full task board and audit backlog: [docs/phase-3/plan.md](phase-3/plan.md).

**Wave 0 — Pre-Phase-3 gate: live validation, release hygiene & owner decisions (must pass before Wave 2+)**

- Merge PR #23 and complete the overdue live checks from Phases 0, 1 and 2 (ADR-0001/0002 live Claude Code & Codex checks, 1a/1b live repo run + dogfooding switch-on, 2a/2b/2c/2d live tailnet/Slack/Linear/OAuth/OpenCode/Pi checks).
- Resolve public/OSS release blockers before publishing: affectUI Pro source (40 files in `apps/web/src/components/ui/`), `v1beta1` schema `$id` domain & freeze, personal email in git history, `actions/attest-build-provenance` public-repo requirement, CLI/product naming, license/open-core split, `packages/cli` version bump to `0.2.0`, `docs/design-partners.md` contact channel, and Electrobun/Hutch binary license audit (`THIRD_PARTY.md`).
- Clean up stale local/repo state (124 worktrees, stale status headers in Phase 1/2 plans).

**Wave 1 — Phase 1/2 carry-over fixes, missing wires & architecture paydown**

- **Missing wires & broken seams:** wire `factory relay serve` in `packages/cli`; update `apps/mac` for team mode/owner socket + Apple Developer ID signing/notarization/auto-update (Milestone 1c completion); implement GitHub comment commands (§8); add `factory gate resolve` for Action-only PR resolution; fix `factory-mcp` hardcoded `0.0.0` version, off-host route and missing §5.8 tools (`ask`, `propose_action`, `resources.request`, `describe/call`); populate `ConnectionView.connectedAt` and `humanReviewMs`; fix cancelled auto-merge 24h wait (`up-reviews.ts`); add `max_tokens` schema limit; fix solo 1,024-token cap retry & unassigned Phase 2 review lows (P2-R2c N5/N6/N8, Wave 3/4/5 accepted lows, local serial `gateway-stack` audit flake, Docker Desktop preview image pull UX & Vite `allowedHosts` guidance).
- **Package boundaries & monolith decomposition:** eliminate all 102 cross-package relative (`../../`) imports and declare the 5 missing workspace deps in `packages/cli/package.json` (`broker`, `linear`, `mcp-gateway`, `relay`, `resources`); decompose monoliths (`packages/workflow/src/decide.ts` 5.9k lines, `dispatch.ts` 4.3k lines, `packages/agent-stage/src/executor.ts` 2.0k lines, `packages/cli/src/up-agents.ts` 1.8k lines, `packages/server/src/projection.ts` 1.3k lines).
- **Persistence & API scaling (mandatory before multi-tenant Postgres):** split `packages/ledger/src/projection.ts` out of its single global row; move `packages/server/src/projection.ts` into core projections with append notifications (removing full-log startup validation and polling in `core-source.ts`); benchmark and optimize Postgres budget-book backfill and Phase 1 migration; unify `TEAM_API_ROUTES` into `API_ROUTES` and clean up unused contract types / reserved schema fields (P2-R3 L5); split the ~1 MB web bundle.

**Wave 2 — Peer resilience & deferred Phase 2 capabilities**

- **Coordinator promotion, handoff & safe recovery (ADR-0018 appendix):** `factory coordinator promote`, planned handoff where the retiring coordinator serves its log until the successor holds the final commit, full capability fencing, whole-log hash chain with non-colliding writer ids, standby blob readiness, and safe `factory backup` / restore.
- **Previews & interactive control (ADR-0020):** on-demand review previews (fresh sandbox from change head during approval), take control / release with pusher attribution, and database branching option.
- **Transport, isolation & developer ergonomics:** HTTPS worker data plane (unblocking remote workers without Tailscale); restricted artifacts/context with role-gating and `artifact.tombstoned` retention (§2.5); filtered read projections for non-maintainer replicas (ADR-0013); directory admin gaps (`update_user`, `reactivate_user`, `set_default_role`, non-owner admin node tokens/`forget`); team policy `dryRun`; `factory apply` / `factory pack add` / `factory.lock`; TypeScript SDK; Gemini CLI and ACP harness drivers; first cloud microVM provider (E2B or Vercel Sandbox); optional `factory up`/`worker` supervision of `factory-net`.

**Wave 3+ — Hosted beta**

- **Multi-tenancy:**
  - multi-tenant Postgres with row-level security
  - S3/R2 blobs, with a customer-bucket option for transcripts
  - per-tenant KMS envelope encryption
- **Workers:**
  - hosted pools on two providers (e.g., E2B/Vercel + Modal/Fly)
  - bring-your-own workers (customer VMs or VPC, outbound only)
  - bring-your-own provider accounts
- **Identity and audit:** SSO (OIDC/SAML), org and team hierarchy, audit log export from the event log.
- **Hosted services:** hosted ARR (per-tenant instance or namespaces, informed by ADR-0003) and the hosted relay folded into the platform with at-rest encryption or customer-controlled ingress (ADR-0017).
- **Operations:** metering and billing (pass-through model costs), SLOs, status page, incident runbook.
- **Migration:** `factory export` and `import` between solo, peer and hosted.
- **More forges:** GitLab and Bitbucket intake, adapting T3's source-control packages.

**Exit:**

- All Phase 0–2 live checks and 4-week peer design-partner pilot completed (or folded into early hosted partners).
- `v1beta1` frozen and public/private release pipeline verified end to end.
- 10 teams on hosted or hybrid.
- A peer team migrates to hosted with its full history (`factory export` / `import`).
- External penetration test passed.

### Phase 4: beyond code, and earned autonomy (10 weeks)

**Prerequisites from Phase 3:** restricted artifacts & context role-gating (required before SRE production logs / DevOps secrets), `humanReviewMs` in the ledger (required for review-minute basket metric), and compiler support for `loop` and `wait` stage kinds (currently rejected in `packages/workflow/src/compile.ts:584`) plus `spawn.inputs` transport (currently refused at compile).

- **Domain packs:**
  - **Perf** (§4.1): the `loop` and `wait` stage kinds, the `bench` runner class (`cpu_governor`, `cpu_pinning`, `idle_timeout` — currently unreferenced in `runner.schema.json`), and the `differential_test`, `aa_noise` and `bench_compare` (`fresh_measurements`, `reps`) gates. It can move earlier for a design partner who needs it, since it reuses the dev pack.
  - **SRE:** read-only investigations with the citation gate, approved runbook actions, and spawned dev fixes (requires `spawn.inputs` and restricted artifacts).
  - **DevOps:** plan/apply with OPA, Checkov, Infracost and change windows; two-person rule; credentials released only after approval.
  - **PM:** specs into issue sets; spawns dev work.
  - **Design:** Figma branch plus Storybook PR; visual diff, axe and token lint.
- **Autonomy engine:** shadow and auto modes, promotion and demotion, sampled audits, kill switch (`promote_when`, `demote_on`, `audit_sample`, `min_runs`, `human_agreement`, `reverts_14d` — reserved in `workflow-template.schema.json`, currently 0 production references).
- **Replay evals and benchmarks**, and a judge calibration queue.
- **Self-improvement, step 2:** the `meta.improve` workflow (§5.12), starting with context records, profile resources and per-stage models.

**Exit:**

- One non-code workflow in production at 3 or more teams.
- One kind of task promoted to `auto` at a design partner, backed by ledger evidence.

### Phase 5: scale and enterprise (ongoing)

- NATS JetStream transport.
- Kubernetes backend with `agent-sandbox` warm pools; snapshots and forks.
- macOS and Windows runners.
- Azure DevOps, Forgejo, Jira and Teams.
- ID-JAG enterprise authorization; SCIM; data residency.
- An optional Temporal backend behind the `Orchestrator` seam.
- Multi-repo coordinated changes and optional live kill-switch for withdrawn models on in-flight runs (ADR-0019 open question).

### Why this order

- **Verify first.** It is our clearest advantage over Warp. It works with whatever agents a team already uses, and it produces the ledger every later decision needs, from autonomy promotion to evals and pricing.
- **Solo before team.** Solo proves the whole loop (intake, sandbox, harness, gates, approvals, effectors, UI) with the fewest moving parts. The same code then splits into a coordinator and workers.
- **Peers before hosted.** Building local-first first stops hosted-only shortcuts from creeping in. Hosted then becomes the same coordinator, multi-tenant.
- **Domains last.** The core stays domain-neutral from day one. Packs only add artifact types, gates and effectors once dev has proven the model.

---

## 10. Risks and open questions

| Risk | Mitigation | Retired by |
|---|---|---|
| Rivet Sandbox Agent is young and has already moved repos | `HarnessDriver` seam; thin exec driver as fallback; T3's Codex/ACP clients copied in as a backstop | Phase 0 spike *(thin exec chosen provisionally; live checks still open)* |
| **Zero live verification across Phases 0–2** | All harnesses, GitHub App, tailnet, Slack, Linear, OAuth/CIMD, and signing were tested only on fakes/synthetic fixtures. Gate Phase 3 Wave 2+ behind Wave 0 live checks | Phase 3 Wave 0 |
| Our own interpreter gets durable-execution edge cases wrong | Coarse stages; idempotency keys on every effect; property and chaos tests (kill coordinator or worker mid-effect); `Orchestrator` seam to Temporal or DBOS | Phase 1–2 fixture exit tests *(live provider commit timing still unverified)* |
| **Single-row ledger & in-memory server projections** | `packages/ledger/src/projection.ts` rewrites one global row per event; `packages/server/src/core-source.ts` folds & validates the whole log in memory at startup and polls. Must be refactored before multi-tenant Postgres | Phase 3 Wave 1 |
| **Monolith files & 102 cross-package relative imports** | `decide.ts` (5.9k lines), `dispatch.ts` (4.3k lines), `executor.ts` (2.0k lines), `up-agents.ts` (1.8k lines) and 102 `../../` imports caused 4–7 review rounds per wave. Decompose and enforce workspace boundaries | Phase 3 Wave 1 |
| **Public/OSS release blockers** | 40 affectUI Pro source files in public tree, personal Gmail in git history, `actions/attest-build-provenance` needing public repo, unfrozen `v1beta1` `$id` domain, unconfirmed Electrobun/Hutch binary licenses | Phase 3 Wave 0 |
| ARR maturity and footprint (10 services; renamed, relicensed and moved within 8 months; no service accounts) | `ResourceResolver` with git-catalog and mirror backends; contribute service accounts upstream; ARR never in the sandbox | Phase 0 spike; Phase 2 |
| Harness isolation flags don't do what the docs imply | Test in Phase 0; check the `system/init` manifest on every run; repo config untrusted by default | **Still open** (Phase 3 Wave 0 live checks C1–C4) |
| Vendor terms for unattended use; Claude Code is proprietary | Install harnesses at run time; bring-your-own API keys; legal review before marketing subscription use | Before Phase 3 hosted launch |
| Tailscale limits (6 free users; proprietary control server) | VPN is never required; Headscale and NetBird paths; outbound HTTPS baseline *(HTTPS worker data plane still needed in Phase 3 Wave 2)* | Phase 2 (replicas) / Phase 3 Wave 2 (workers) |
| SQLite and Postgres behave differently | Query builder for both dialects; full suite on both in CI; PGlite as a fallback *(budget-book backfill & large-log migration unbenchmarked on Postgres)* | Continuous / Phase 3 Wave 1 |
| Gaps in the TypeScript stack: CEL libraries less mature than cel-go; Bun's Node compatibility | Runtime-neutral code; CI on both Bun and Node; the CEL conformance suite in CI, with cel-go in Wasm as the fallback | Phase 0 |
| Webhook ingress for local installs | Polling by default; relay; Socket Mode *(`factory relay serve` CLI command missing — Phase 3 Wave 1; relay encryption — Phase 3 Wave 3)* | Phase 2 / Phase 3 |
| LLM-judge cost and noise | Advisory by default; sampling; calibration before promotion | Phase 4 |
| Gateway or broker becomes the new attack surface | Rule of Two invariants as automated tests; injection red-team on every release; short-lived, audience-bound tokens | Every phase |
| T3 Code churn | Copy code at pinned SHAs; provenance file; never track main | Continuous |
| Too many domains at once | Packs gated to Phase 4; dev only until the ledger shows the model works | Phase 4 |
| Self-improvement drifts, or games its own metrics | One change per proposal; a held-out eval set; the `no_loosening` gate; a basket of metrics; a person always approves; a watch after merging | Phase 4 |
| Optimization agents game the benchmark, or noise produces false winners | The yardstick is approved and locked before the search; measurement runs outside the agent's sandbox; held-out inputs; an A/A noise check; fresh measurements to confirm | Phase 4 |

**Decisions that are yours to make (updated 2026-11-29):**

1. **License and business model.** Apache-2.0 + DCO is set on the repo (2026-11-24), and affectUI Pro is approved inside binaries only. Still open: open-core split for hosted multi-tenancy/SSO/relay, and how to remove/replace the 40 affectUI Pro source files before making the repo public.
2. **Schema `$id` domain and `v1beta1` freeze.** Confirm `https://schemas.agentrail.dev/factory/v1beta1/` (or name another) so `v1beta1` can freeze and tag.
3. **First cloud sandbox provider.** E2B (pause and resume, egress lists, `Secret.fill`) or Vercel Sandbox (fork, `networkPolicy`, credentials injection, usage reports on `stop()`).
4. **Hosted ARR:** ADR-0003 rated self-hosted ARR optional and default/hosted no-go; decide whether design partners or hosted tenants need ARR at all.
5. **Name**, CLI command and config directory. `factory` and `.factory/` are placeholders and collide with Factory.ai's branding.
6. **Phase 1 & 2 operational defaults & release timing:** Apple Developer ID for Mac app signing/notarization, relay hosting & privacy terms, live-run approval & credentials, design-partner contact channel in `docs/design-partners.md`, and whether live guidance excludes the sender from approving (ADR-0020) or a withdrawn model kills in-flight runs (ADR-0019).

---

## 11. Sources

**Research notes** (full citations, dated 2026-11-21):

- [`research_notes/Software factory architecture plan/`](../research_notes/Software%20factory%20architecture%20plan/): `native_evaluation.md`, `t3code_review.md`, `warp_parity_baseline.md`, `infra_sandbox_sync_workflow.md`, `mcp_auth_skills_arr.md`, `workflow_gates_and_ui.md`
- [`research_notes/Software factories for small startups/`](../research_notes/Software%20factories%20for%20small%20startups/) and the [prior report](../reports/Software%20factories%20for%20small%20startups.md)

**Primary sources this plan leans on most:**

- **Warp:**
  - [Factories docs](https://docs.warp.dev/factories/): [self-hosting](https://docs.warp.dev/factories/self-hosting/), [scorers](https://docs.warp.dev/factories/measure-and-improve/scorers/), [Blueprints](https://docs.warp.dev/factories/blueprints/), [Home](https://docs.warp.dev/factories/factory-home/), [infrastructure and security](https://docs.warp.dev/factories/infrastructure-and-security/)
  - [warp-factory-examples](https://github.com/warpdotdev/warp-factory-examples)
- **native:** [withnative/native @ c4edccf](https://github.com/withnative/native/tree/c4edccfba9c93deebf417b20e0db4a409cb1a828), including `SELF_HOSTING.md`, `docs/local-standby.md`, `src/mcp/guides/coordination.md`
- **T3 Code:** [pingdotgg/t3code @ f9b19a7](https://github.com/pingdotgg/t3code/tree/f9b19a7f855b7e10f057cab6b4bc17ea43188623), including `packages/provider-core`, `packages/contracts`, `CONTRIBUTING.md`, `docs/internals/adding-a-provider.md`
- **ARR:** [AgenticResourceRegistry](https://github.com/AgenticResourceRegistry/AgenticResourceRegistry), including its docs on core concepts, review and publish, versioning, and integrations
- **MCP:**
  - [spec 2026-07-28 changelog](https://modelcontextprotocol.io/specification/2026-07-28/changelog), [authorization](https://modelcontextprotocol.io/specification/2026-07-28/basic/authorization)
  - [Enterprise-Managed Authorization](https://modelcontextprotocol.io/extensions/auth/enterprise-managed-authorization), [Client Credentials](https://modelcontextprotocol.io/extensions/auth/oauth-client-credentials)
- **Harnesses:** Claude Code [MCP](https://code.claude.com/docs/en/mcp), [headless](https://code.claude.com/docs/en/headless) and [CLI reference](https://code.claude.com/docs/en/cli-reference); [Agent Skills spec](https://agentskills.io/specification)
- **Context bloat:** [Anthropic advanced tool use](https://www.anthropic.com/engineering/advanced-tool-use), [code execution with MCP](https://www.anthropic.com/engineering/code-execution-with-mcp), [Cloudflare Code Mode](https://blog.cloudflare.com/code-mode-mcp/)
- **Gateways:** [agentgateway](https://github.com/agentgateway/agentgateway); Pomerium
- **Sandboxes:** [ComputeSDK](https://github.com/computesdk/computesdk), [Rivet Sandbox Agent](https://github.com/rivet-dev/agents/tree/main/sandbox-agent), [kubernetes-sigs/agent-sandbox](https://github.com/kubernetes-sigs/agent-sandbox)
- **Networking:** [tsnet](https://pkg.go.dev/tailscale.com/tsnet), [Tailscale pricing](https://tailscale.com/pricing), [Headscale](https://github.com/juanfont/headscale)
- **Optimization and self-improvement:**
  - [AlphaEvolve](https://deepmind.google/discover/blog/alphaevolve-a-gemini-powered-coding-agent-for-designing-advanced-algorithms/), [OpenEvolve](https://huggingface.co/blog/codelion/openevolve), [GEPA](https://arxiv.org/abs/2507.19457), [Warp self-improvement](https://docs.warp.dev/factories/measure-and-improve/self-improvement/)
  - [METR on reward hacking](https://metr.org/blog/2025-06-05-recent-reward-hacking), [TechCrunch on Sakana's AI CUDA Engineer](https://techcrunch.com/2025/02/21/sakana-walks-back-claims-that-its-ai-can-dramatically-speed-up-model-training/)
  - [Duet benchmarking (Bulej et al., ICPE 2020)](https://arxiv.org/abs/2001.05811), [CodSpeed CPU simulation](https://codspeed.io/docs/instruments/cpu)
- **Gates and approvals:**
  - [gh-aw safe outputs](https://github.github.com/gh-aw/reference/safe-outputs/), [GitHub Copilot cloud agent risks](https://docs.github.com/en/copilot/concepts/agents/cloud-agent/risks-and-mitigations), [GitHub Environments](https://docs.github.com/en/actions/reference/workflows-and-actions/deployments-and-environments)
  - [Spacelift policies](https://docs.spacelift.io/concepts/policy), [Atlantis](https://www.runatlantis.io/docs/command-requirements.html), [Renovate automerge](https://docs.renovatebot.com/key-concepts/automerge/), [Datadog Bits guardrails](https://docs.datadoghq.com/bits_ai/bits_remediation/guardrails.md), [Spec Kit](https://github.com/github/spec-kit)
- **Security:** [Microsoft, securing CI/CD in an agentic world](https://microsoft.com/en-us/security/blog/2026/06/05/securing-ci-cd-in-agentic-world-claude-code-github-action-case)
