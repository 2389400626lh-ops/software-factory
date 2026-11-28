# ADR-0019: Team policy floors and group budgets

- **Status:** proposed
- **Date:** 2026-11-27
- **Task:** P2-00d · **Author:** design agent, Claude Opus 5.5
- **Plan sections:** docs/architecture-plan.md §3.3 (the four layers, floors, `factory validate`, runs keep their version), §5.6 (principals), §5.7 (task profiles), §9 Phase 2 ("Team policy floors on the coordinator", "Budgets per workflow and per team")
- **Related:** ADR-0015 (roles; `team_policy.manage`; the open question on "per-team budgets"), ADR-0013 (one engine, `composeDomains`), ADR-0018 (one writer, the commit chain), ADR-0009 (the team policy layer left out as a later kind)

## Question

§3.3's second layer, **team policy**, lives on the coordinator and is edited by admins. It sets floors a repository can tighten but never loosen, the harnesses, providers and models a team allows, and budgets. Phase 2 has to decide:

- what form the policy takes, where it is kept, and how a run knows which policy it ran under;
- what the floors are, and how they apply at compile time, in `factory validate` and at run time;
- whether solo mode has one;
- how budgets on directory groups (ADR-0015's reading of "per-team budgets") are admitted at run start, so that two runs starting at once never both pass one remaining limit: what is reserved, when it is released, what a refusal looks like, and how a person overrides it.

## What exists

- **Budgets** (P2-08, `packages/budgets`): `BudgetPolicy.admit` is pure. It checks the run's workflow window (`budgets.workflows` in factory.yaml), each group owning the repository (`Group.budgets` in the directory), then the repository's own `budgets.daily` and `budgets.monthly`, over spend deltas (`SpendDelta`) and open reservations (`BudgetReservation`). A window is the UTC day or month. Nothing calls it yet: its comment says the engine decides it inside the transaction that starts the run (P2-40).
- **Groups** (P2-03): `Group { id, members, repos, budgets }`, put with `put_group` under `directory.manage`. `DirectoryView.owners(repo)` gives the groups whose `repos` globs match.
- **The role table** (ADR-0015): `team_policy.manage` is the admin's, and nothing uses it yet.
- **Compile** (`packages/workflow/src/compile.ts`): a run's whole configuration is one `RunConfig`, stored as a blob under its `configDigest`, pinned on `run.created`. Runs in flight keep the version they started with.
- **`BlockedReason`** already has `budget_exceeded`, and `GroupBudgets`' description already says "a run that would start over a limit is blocked as budget_exceeded".
- **The commit chain** (ADR-0013, ADR-0018): every write transaction on the coordinator is one commit chained to the one before, so write transactions are serial.

## Options considered

### Where the policy lives

| Option | For | Against |
| --- | --- | --- |
| **A versioned document, recorded as an event on the coordinator** (chosen) | Audited and replicated like the directory; a run pins its version and digest; admins edit it through the API and the CLI; `factory validate` can check a copy of it offline | A new event, a small domain and two routes |
| A file on the coordinator host (`team-policy.yaml` in the state directory) | Nothing to build | Not audited, not replicated, edited outside the role table; nothing tells a run which version it ran under |
| In each repository's `.factory/` | Reviewed like config | A pull request could loosen its own floors, which is exactly what floors exist to stop |
| Inside the directory's own events and command set | One domain | The directory domain (P2-03) is identity: merging policy into it widens a security-reviewed reducer for no gain. A separate stream keeps it apart and lets it be read on its own |

### How floors apply on the coordinator

| Option | For | Against |
| --- | --- | --- |
| **Raise what has an order; refuse what doesn't** (chosen) | A new floor never silently stops every repository at once; nothing ever runs below a floor; `factory validate` still reports every place a repository is below one, so authors fix them | Two behaviours to explain: raised and refused |
| Refuse any workflow below a floor | One rule | Tightening a floor makes every repository's workflows uncompilable at once; the team stops until each is fixed |
| Raise everything, refuse nothing | Never stops | A required gate or a forbidden model can't be "raised": there is nothing sensible to put in its place |

### Budgets

| Option | For | Against |
| --- | --- | --- |
| **Reserve the run's estimate, capped by its own cost limit, at the start transaction; release it at its final status** (chosen) | Two runs starting at once can't both fit into one remaining limit by their estimates; uses P2-08's `admit` as built; a waiting run keeps holding what it may still spend | A run can spend past its estimate, so a window can be overrun by what runs spend beyond their estimates |
| Reserve each run's `max_cost_usd` | No window is ever overrun by runs with a limit | Runs typically spend a fraction of their limit, so a group's budget would admit a few times fewer runs than it can pay for; runs with no limit reserve nothing anyway |
| Check spend only, reserve nothing | Simplest | Two runs starting at once both pass one remaining limit: the 2d check (6) fails by design |
| Admit per attempt instead of per run | Tracks spend closer | An attempt refused halfway leaves a run half done; the brief asks for admission at run start |

## Decision

**GO WITH CONDITIONS:** team policy is a versioned `TeamPolicy` document recorded on the coordinator as `team_policy.set`. Each run pins the version and digest it was compiled under. Floors are applied at compile time: values with an order are raised to the floor, everything else below a floor is refused, and `factory validate` reports both as errors. Budgets on directory groups stay on the groups; team policy adds an optional team-wide total. Admission reserves each run's estimate inside the transaction that starts it.

### 1. The document

`schemas/v1beta1/team-policy.schema.json`, root `TeamPolicy`, a new `validate` kind. It is a configuration document (snake_case), like factory.yaml, because it is §3.3's layer 2 and its floors name configuration values:

```yaml
apiVersion: factory/v1beta1
kind: TeamPolicy
description: Acme platform team, after the November incident review
spec:
  floors:
    gates:
      - { kind: builtin.secret_scan, enforcement: hard_mandatory, required: true }
      - { kind: builtin.protected_paths, enforcement: hard_mandatory }
      - { kind: command, enforcement: soft_mandatory }
    approvals:
      exclude: [requester, run_initiator, agent, last_pusher]
      min_count: 1
      before_effectors: [github.merge_pull_request]
    never_auto:
      tiers: [high]
      classes: [deps]
      paths: ["infra/**", ".github/workflows/**"]
  allow:
    harnesses: [claude-code, codex]
    providers: [anthropic, openai]
    models: ["anthropic/*", "openai/gpt-6.2*"]
    profiles: [bugfix-small, docs, sre-readonly]
  budgets:
    monthly: { max_cost_usd: 2000 }
```

Every key is optional. An absent key sets nothing: no floor, no restriction, no team total. An empty `spec` is a valid policy that does nothing, which is how an admin clears one.

**It is never in a repository.** `factory validate` refuses a `kind: TeamPolicy` file under `.factory/` (it isn't a `DocumentKind`), and the coordinator ignores one there. A repository can't carry its own floors.

### 2. Where it is kept

- **On the coordinator, as events** in the stream `team_policy`:
  - `team_policy.set` `{ version, digest, policy, previousDigest?, reason? }`, by the admin who set it (a `user` actor).
  - `version` starts at 1 and rises by one with each set.
  - `digest` is the SHA-256 of the policy's canonical JSON (the same canonical form as `configDigest`).
- **A small domain** in `@agentrail/directory` (`src/policy.ts`), composed into the coordinator's engine beside the directory (`composeDomains`), decides one command, `set_team_policy { policy, expect, reason? }`:
  - it is refused unless `DirectoryView.canActAs(proof, actor, "team_policy.manage")` holds on the directory read in the same transaction, as every directory command is;
  - `expect` is the version the admin read. Any other version is refused `stale_policy`, with the current version, so two admins can't overwrite each other unseen;
  - a policy that fails the schema is refused `invalid_policy` with the errors;
  - a policy whose digest equals the current one changes nothing (no event).
- **Its view,** `TeamPolicyView { version, digest, policy }` (the workflow contract), is read by the run decider in the transaction that starts a run, as the directory is.
- **Replicas** copy it with the rest of the log. Its events are `as_stored` in the disclosure table: every viewer may read the floors.
- **Routes** (`TEAM_API_ROUTES.teamPolicy`):
  - `GET` (`read`): `TeamPolicyResponse`, which is `{ version: 0 }` before the first set;
  - `PUT` (`team_policy.manage`): `TeamPolicyPut { policy, expect, reason? }` → 200 `TeamPolicyResponse`, 409 `stale_policy`, 422 `invalid_policy`.
- **CLI:** `factory team policy show [--json]` and `factory team policy set <file> [--reason …]` over the owner socket, as `factory team` already works.

**Group budgets stay on groups.** `Group.budgets` (P2-03, P2-08) is already built, and `put_group` stays under `directory.manage`. Both actions are the admin's alone, so nobody gains or loses anything by it. Team policy holds only the team-wide total.

### 3. A run pins the policy it was compiled under

- **The coordinator compiles under the current policy.** Compile takes the `TeamPolicyView`, applies the floors (§4), and writes the pin into the `RunConfig` (`teamPolicy: { version, digest }`), so `configDigest` covers it. The coordinator compiles again whenever a `team_policy.set` lands, as it does when `.factory/` changes.
- **A built-in workflow the policy refuses is left out, not an error** (P2-F82). The repository can't change a built-in, so where the policy refuses something in the built-in's own file (an Anthropic-only `allow` against `dev.issue-to-pr`'s `openai/*` judge, say), compile leaves the built-in out of the compiled factory with a warning naming it and the rule, instead of failing every compile; a submit or intake source that names it is refused `team_policy_refused` with that reason, and `factory validate --team-policy` reports it as a warning (condition 2 applies to the repository's files). A refusal at the repository's own files, and a workflow that `extends` the built-in, are errors as before.
- **`run.created` records the pin** (`RunCreatedPayload.teamPolicy`, beside `configDigest`). `factory explain <run>` shows which floors raised which values.
- **The start transaction checks the pin.** The `submit` command carries the pin it was compiled under. When the policy read in the transaction has another digest, the command is refused `stale_policy`; the coordinator compiles again and submits once more, with the same idempotency key. So no run starts under a policy that was replaced between compiling and starting.
- **Runs in flight keep their policy,** as they keep their configuration (§3.3). A floor tightened today doesn't reach a run started yesterday. To stop those, cancel them. (Whether a live "kill switch" for a model is wanted is an open question below.)

### 4. The floors, and how each applies

The order of enforcement is `shadow` < `advisory` < `soft_mandatory` < `hard_mandatory`.

| Floor | At compile, on the coordinator | In `factory validate --team-policy` | At run time (decider) |
| --- | --- | --- | --- |
| `floors.gates[].enforcement`: every gate of `kind` is at least this | **Raised:** every gate of that kind anywhere (an agent stage's gates, a `gate` stage, a fanout's branch and merge gates, an effect's preconditions) gets the floor's enforcement when its own is lower | Error `team_policy_floor` at the gate, naming its enforcement and the floor's | — (pinned) |
| `floors.gates[].required`: a gate of `kind` must check every applied change | **Refused** when an effect stage applies a `git/change` that no gate of that kind checked first: in the agent stage that produced it, in a `gate` stage with no `when` whose input it is, or in the fanout's merge gates. A gate in a stage with a `when` doesn't count: it can be skipped | Error `team_policy_required_gate` at the effect stage | — |
| `floors.approvals.exclude` | **Raised:** each approval policy's `exclude` gains the missing exclusions. An absent `exclude` already excludes all four | Error at the policy's `exclude` | — |
| `floors.approvals.min_count` | **Raised** for `approvers` + `count`. **Refused** for a `quorum` whose counts add up to less: which group should give the extra approval isn't a choice compile can make | Error at the policy | A raised count the approvers can't meet blocks as today (`policy_denied`, "no quorum") |
| `floors.approvals.before_effectors` | **Refused** when an effect stage with one of these effectors has no approval before it bound to the artifact it applies (an `approval` stage or an agent stage's `approval`), or only one guarded by a `when` | Error at the effect stage | — |
| `floors.never_auto.tiers`, `.classes` | **Raised:** they are taken out of the workflow's `autonomy.scope`; a scope left with no tier turns autonomy off (`mode: approve`) | Error at `autonomy.scope` | Checked again when the decider would auto-approve: a run whose tier or class is listed is approved by a person, and `approval.requested` says why |
| `floors.never_auto.paths` | — (the change isn't known) | — | A run whose change touches a listed path is approved by a person, as above |
| `allow.harnesses`, `.providers`, `.models` | **Refused** where a stage, agent, workflow or factory default, or an `llm_judge` gate, names one that isn't allowed, and where the fallback harness (`claude-code`) is used and isn't. Under a policy that restricts models or providers, a stage that names no model is checked against its harness's default (pinned in `RunConfig.harnessModels` and sent on the attempt's request), and a judge with no model is refused (P2-R1 H4) | Error at the value | Harnesses and models are literal values in v1beta1 configuration, so the compile check covers every one a workflow names. The effective model, a harness's default included when no layer names one, is checked again when the stage starts (`blocked: policy_denied`, naming the value and the policy; P2-R1 H4). *Changed after P2-R1 L5: this row said templated harnesses and models were checked at stage start, but configuration doesn't accept templates there.* |
| `allow.profiles` | **Raised:** `RunConfig.profiles` keeps only the allowed profiles. **Refused** where a stage or agent names a disallowed profile as a literal | Error at the `profile` | Profile selection uses only the eligible set (§7); a templated name outside it is `policy_denied` |
| `budgets` | — | — | Admission (§6), as the `team` scope |

- **A model is allowed** when its vendor (the part before `/`) is in `providers`, if that is set, and it matches one of `models`, if that is set. `models` uses `ModelSelector`'s `*`.
- **Raising is recorded.** The compiled config keeps a list of what each floor changed (`RunConfig.floors`, in P2-40a's lane), so `factory explain` can say "secret_scan: advisory in .factory/gates/secrets.yaml, raised to hard_mandatory by team policy v4".
- **The schema refuses a floor that can't hold:** an `llm_judge` floor above `soft_mandatory` (the gate schema already refuses a hard-mandatory judge).

### 5. Solo mode, and how `factory validate` gets the policy

- **Solo mode has no team policy.** The owner writes the repository config and would only be setting floors against themselves; solo mode stays zero-config (ADR-0015). `TEAM_API_ROUTES.teamPolicy` answers 404 in solo mode, as `users` does. `factory team init` creates no policy: a new team starts at version 0, with no floors.
- **`factory validate` stays offline.** It reads the policy from a file only:
  - `factory validate --team-policy <file>` checks the repository against a `TeamPolicy` document (YAML or JSON), and `-` reads it from standard input;
  - so a developer checks against the live policy with `factory team policy show --json | factory validate --team-policy -`, which uses the owner socket through the CLI command, not through validate;
  - without the flag, no floors are checked, and the JSON report says so (`teamPolicy: null`).
- **The coordinator's own checks use the live policy:** its compile, and the "Factory config" check run it posts on pull requests that touch `.factory/` (§3.3).
- A solo user may still run `factory validate --team-policy` against a file: it is only a check.

### 6. Budget admission at run start

**Scopes,** checked in this order, each daily then monthly (P2-08's order, with `team` added last):

1. `workflow`: the repository's `budgets.workflows[<name>]`;
2. `group`: each group owning the repository, its `Group.budgets`;
3. `factory`: the repository's `budgets.daily` / `budgets.monthly`;
4. `team`: the pinned team policy's `budgets`, over every run on the coordinator.

**What is reserved:** the run's estimate, capped by its own limit: `min(estimate.usd.expected, limits.max_cost_usd)`. With no estimate (no history and no price table), the run's `max_cost_usd`. With neither, 0, recorded as `basis: none`: such a run takes nothing from a window but its spend still counts. The coordinator computes the estimate before it submits (it is pure over the ledger) and the `submit` command carries it; the limits are checked inside the transaction.

**In the start transaction.** The `submit` command's transaction, the one that records `run.created`:

1. reads the spend deltas and open reservations from a projection kept in the same store (a budget book, P2-40a; `BudgetBook` in the workflow contract), the groups owning the repository (`DirectoryView.owners`), the repository's budgets from the pinned config, and the team budget from the pinned policy;
2. calls `admit`;
3. records either `budget.reserved { runId, usd, basis, scopes }`, or the block below.

Write transactions on the coordinator are serial: each is one commit, chained to the last (ADR-0013, ADR-0018). So the second of two runs starting at once reads the first one's reservation, and both can't pass one remaining limit. P2-40a tests this with two concurrent submits on SQLite and on Postgres.

**Settlement.** An open reservation holds `max(usd − spentUsd, 0)` in every window containing `now`: spend is counted as its usage is recorded, so a run's hold shrinks as it spends (P2-08). It is released in the transaction that gives the run a final status (succeeded, failed, canceled, no-op, rolled back): `budget.released { runId, usd, spentUsd }`. Nothing else releases it. A run waiting on a person keeps holding its unspent estimate, because it may still spend (a revision, a retry).

**A refused admission** is still a run, so the work item isn't lost:

- `run.created`, then `run.status_changed` to `blocked`, reason `budget_exceeded`, with `blocked.budget`: `{ scope, window, limitUsd, spentUsd, reservedUsd, expectedUsd }`. It reserves nothing.
- The sentence says what to change. For example: "The group platform's monthly budget is $500.00: $480.10 is spent and 3 open runs hold $15.00, so this run's estimate of $8.20 doesn't fit. An admin can raise the group's budget, or start the run over budget."
- **Whose move it is:** the scope's owner. A `group` or `team` window is the admins'; a `workflow` or `factory` window (the repository's own budgets) is the maintainers'. A run that reaches its *own* `max_cost_usd` stays the requester's, as today.
- **It is admitted again,** by the same rule in the same kind of transaction, with the estimate it recorded (`blocked.budget.expectedUsd`):
  - when a person retries it;
  - by a timer at the end of the window that refused it (the next UTC midnight or month);
  - P2-40a may also re-admit blocked runs, oldest first, when a reservation in the same scope is released or a budget changes. That is an improvement, not a condition.

**Overriding** is a retry with a reason: `RunActionRequest` `retry` gains an optional `overBudget: { reason }` (at least 10 characters, as a waiver's).

- **Who:** the refusing scope's owner. `team_policy.manage` (admins) for `group` and `team`; `runs.act_any` (maintainers) for `workflow` and `factory`. In solo mode, the owner. Checked with `canActAs` in the action's transaction.
- **What it does:** admits the run past that window, and past each further refusing window the same person owns, in admission's order. It stops at the first refusing window they don't own, which blocks the run for that window's owner. The run still reserves its estimate, which counts against every window, the overridden ones included.
  - *Changed in P2-40a:* passing only one window per retry would never let a run over two windows of one owner start: the block records no earlier override, so a second retry would undo the first. An admin owns every window, so one admin retry passes all of them.
- **Recorded:** `budget.reserved` with `override: { scope, window, reason, passed? }`, by the person who overrode it: the window the block named, and in `passed` every further window the retry passed (added by the lead after P2-40a, so the record names each one).

### 7. Task profiles within policy

Profile selection belongs to P2-40a with the floors, because the policy decides who is eligible.

- **Chosen when each agent stage starts,** not when the run is created. A profile's `match` reads `work.class`, which triage sets, so the first moment it can be decided is the first agent stage after triage. Selection is deterministic over the pinned config and the work item, so every attempt of a stage gets the same answer.
- **The eligible set** is the pinned `RunConfig.profiles` (already cut to `allow.profiles`), cut again to the workflow's `spec.profiles` when it lists them (new, optional: a workflow can say "only these").
- **The choice** is P2-36's `classify(work, { named, eligible })`: the stage's or agent's `profile` if one is named, else the first eligible profile whose `match` holds. It replaces the first-match loop in `resolveAgent`. Its errors block the run: `policy_denied` for a named profile outside the set; `resource_invalid` and `resource_not_found` as `policy_denied` with their sentence.
- **Recorded** on `stage.started`: `profile` and `bundleDigest` (both exist; `bundleDigest` is the pin from the profile's `resources.arr`), and the new `profileBy` (`named` or `match`).
- **Resolved at the coordinator** when the attempt's request is built (the dispatcher's request preparation, before the handover), through the new `ProfileResolution` port over P2-36's `ResourceResolver`. The pinned bundle and any extra text skills are checked against their digests there, stored as one blob (a `ProfileArchive`), and the request names it (`AgentStageRequest.resources`). The lease may read that blob, so a remote worker renders the same skills as the coordinator's own worker, and no worker needs the catalog or ARR. A `lock_mismatch` ends the attempt before any sandbox starts, as a non-retryable failure; `resource_unavailable` is retried like any infrastructure failure.

### 8. What the coordinator builds for an attempt travels on its request

A remote worker (`factory worker`) runs the same executor as the coordinator's own worker, with none of the coordinator's services: no catalog or ARR, and no team context service. So anything an attempt needs from them is built at the coordinator, when the dispatcher builds the attempt's request for its lease, and carried on `AgentStageRequest`:

- **`resources`** (§7): the resolved profile's reference; its bytes are a blob the lease may read.
- **`context`** (P2-42, decided with the lead during Wave 4-0): the attempt's context pack and intent briefing, as `AttemptContext`, the structural shape of P2-42's `PromptAttemptContext`. P2-42 had built them through a `ContextPromptProvider` in the executor's deps, which only the coordinator's own worker has, so a remote attempt's prompt would have had no context. Now the coordinator calls that provider when it builds the request, and the executor renders only what the request carries, wherever it runs.
  - The pack's text is **untrusted data**: the prompt fences it and says it is data, not instructions, and marks what agents wrote.
  - The briefing carries **only** paths, holder ids, expiries and the titles of runs the reader may see: never another run's content.
- The worker protocol doesn't validate the request against a JSON Schema, so nothing else changes on the wire; the request stays within `SYNC_LIMITS.requestBytes` (a pack is at most the profile's token budget, tens of kilobytes).

## Consequences

- **New contracts:**
  - `team-policy.schema.json` (`TeamPolicy`, `TeamPolicySpec`, `GateFloor`, `ApprovalFloors`, `NeverAuto`, `PolicyAllow`, `TeamBudgets`, `TeamPolicyPin`), a new `validate` kind;
  - events: `team_policy.set`, `budget.reserved`, `budget.released`;
  - `RunCreatedPayload.teamPolicy`, `BlockedDetail.budget` and `BlockedInfo.budget` (`BudgetBlock`, with the schema's `SpendScope`, the same shape as the workflow contract's `BudgetScope`), `StageStartedPayload.profileBy`, `WorkflowSpec.profiles`;
  - in the workflow contract: `TeamPolicyView`, `BudgetBook`, `BudgetScope`'s `team` member, `BudgetAdmissionInput.team` and `overridden`, `ProfileResolution`, `ProfileArchive`, `ResolvedProfileRef`, `AgentStageRequest.resources`, and `AgentStageRequest.context` (`AttemptContext`, §8);
  - in `api.ts`: `TEAM_API_ROUTES.teamPolicy` and `budgets`, `TeamPolicyResponse`, `TeamPolicyPut`, `TeamPolicyRefusal`, `BudgetsResponse`, and `retry`'s `overBudget`.
- **The engine lane** (P2-40a): floors in `compile.ts` and `overlay.ts`, admission and profile selection in `decide.ts`, the pin check and the estimate in `coordinator.ts`, the budget book, `validate --team-policy` in `packages/cli/src/checks`.
- **The directory package** gains the policy domain (P2-47).
- **The architecture plan's §3.3** table should read, for layer 2: "On the coordinator, as versioned events edited by admins; each run pins the version it was compiled under".
- **ADR-0015's open question on per-team budgets** is answered: group budgets, plus an optional team-wide total in team policy.
- **The budget book is a versioned projection** (added in P2-F76, after P2-R1 H6). On a store written before the book existed, core folds its row from the whole log, once, in the coordinator's first transaction, before anything that transaction decides reads it, and records the version it built (`projection-version:budget`). So an upgraded coordinator never admits against a book missing this month's spend, and a run still open at the upgrade has its later usage counted. A run created before Wave 4 recorded no `groups`: its spend counts in its workflow's, repository's and the team's windows, never in a group's. A replica never writes the row in a read: it folds the log in memory until the transaction that ingests its next commit, which writes its rows anyway, installs it. Raising `BUDGET_BOOK_VERSION` folds every store's book again.

### Conditions

1. **No run below a floor.** A property test over generated workflows and policies: after compile, every gate, approval policy and autonomy scope is at or above every floor, or the workflow didn't compile.
2. **Validate agrees with compile.** For every fixture where compile raises or refuses, `factory validate --team-policy` reports an error at the same place.
3. **Two at once.** Two runs submitted concurrently, each fitting alone but not together, on SQLite and on Postgres: exactly one is admitted, the other blocks `budget_exceeded` naming the window.
4. **A stale pin is refused.** A policy set between compile and submit makes the submit refuse `stale_policy`, and the retry starts the run under the new policy.
5. **Release is exact.** Every run that reserved has exactly one `budget.released`, in the transaction of its final status, after a coordinator restart too.
6. **Override is scoped.** An override admits past only windows its actor owns, each recorded on `budget.reserved`; another owner's window still refuses, and a requester's override is refused.

## Not verified

- **Postgres serialisation of admission.** The commit chain serialises writes on SQLite by construction. On Postgres it relies on the chain's head being read and written in every commit; P2-40a must show the concurrent case there.
- **Estimates.** How far `estimate.usd.expected` is from what runs spend is unknown until live runs: the first weeks of design partners will show whether windows are overrun often.
- **The book's backfill on a large log and on Postgres** (P2-F76). The first transaction after an upgrade folds every run event once; its cost was measured only on test logs, and its tests ran on SQLite and the in-memory store, not Postgres.
- **Raising gate enforcement on packs.** Raising a pack template's gate is the same as raising a repository's, but no pack other than the built-in `dev.issue-to-pr` exists to try it on.

## Open questions

- **For the owner: a team-wide total.** This ADR adds one as an optional key, off unless an admin sets it. Is one wanted at all, or are group and repository budgets enough?
- **For the owner: a live kill switch.** Runs keep the policy they started under. Should `allow` (a model or provider withdrawn after an incident) also apply to runs in flight, at each new attempt?
- **A dry run for policy changes:** `PUT` with `dryRun: true`, answering which workflows each repository would have raised or refused. Useful before tightening a floor; not built in Phase 2.
- **Reservation by percentile:** reserving the estimate's `high` instead of `expected` would overrun windows less often and admit fewer runs. The design partners' spend will decide.
