# @agentrail/ledger

The run ledger and Insights v0 (architecture plan §5.2, §5.5, §5.10 item 7, §9 Milestone 1a).

- A **projection** from catalog events to ledger entries that can be rebuilt from the log.
- **JSONL export and import**, so a GitHub Action run can hand its records to a laptop.
- **Insights v0**: pure functions over entries.

```ts
import { entriesFromStreams, exportJsonl, insights, ledgerStreamProjection, parseJsonl, planImport } from "@agentrail/ledger";

// In a packages/core Domain:
const domain = { projections: { ledgerStreams: ledgerStreamProjection }, /* … */ };
const rows = await Promise.all(streamIds.map(async id => (await engine.projections(id)).ledgerStreams));
const entries = entriesFromStreams(rows);

const file = exportJsonl(entries);                       // stable bytes
const { entries: incoming, problems } = parseJsonl(text); // bad lines reported, not fatal
const plan = planImport(entries, incoming);              // what changes, and a report
const numbers = insights(plan.entries, { from: "2026-11-01T00:00:00Z" });
```

## The entry

`schemas/v1beta1/ledger-entry.schema.json` (`LedgerEntry`). One entry per finished run or
verification. Examples: [`examples/ledger/ledger.jsonl`](../../examples/ledger/ledger.jsonl).

| Field | What it holds |
| --- | --- |
| `id`, `version` | `le_<run id without r_>`, the same on every machine. `version` = run events + work item events folded in; it only grows |
| `runId`, `workItem`, `workflow` | The run; the work item's title, external id, URL, repo and labels; the pinned template |
| `taskKind` | `{ value, basis }`, see below |
| `source` | Who authored the change: `harness` (with harness and models), `bot` or `human` (with the forge login), or `unknown` |
| `verifyOnly` | True when the run only verified someone else's change |
| `outcome` | `{ value, basis, eventId, determinedAt, reason, acceptedAs, edits, decidedBy }`, see below |
| `gates` | Per gate, sorted: kind, enforcement, latest result (after waivers), executions, failures, failure fingerprints with counts, flaky flag and flaky test names |
| `attempts` | Agent stage executions, gate passes, retries |
| `cost` | USD and tokens, total and by model (`unknown` when the stage did not name one) |
| `byStage` | USD and active time per stage id, summed over the stage's attempts (from `stage.completed.usage`); absent when no stage reported usage |
| `time` | `agentActiveMs`, `wallClockMs`, `approvalLatencyMs`, `humanReviewMs` (elapsed request-to-human-decision time) |
| `createdAt`, `finishedAt`, `updatedAt` | Run created; outcome determined (or last pass, while pending); latest event |
| `provenance` | `coordinator` + node, or `github_action` + node, repo, workflow run id and attempt |

### Task kind

1. The work item's `class` (set at intake or by triage, `work_item.classified`): basis `work_item_class`.
2. A `kind:<value>` or `kind/<value>` label: basis `label`.
3. A well-known label (`bug` → `bugfix`, `dependencies` → `deps`, `documentation` → `docs`, … see
   `KNOWN_LABELS`): basis `label`.
4. Otherwise `unclassified`.

Values are normalized to the form a work item's class has (`Bug-Fix` → `bug_fix`). Pass
`classify` in the options to replace the rules.

### When an entry exists

A run gets an entry once it has a final status, a `change.resolved` or `change.reverted`, or (for
a verify-only run) a completed gate pass. Agent runs still in progress have none.

## How outcomes are derived

`outcomeOf` in `src/entries.ts` is the single implementation. In priority order:

| Signal | Outcome | `basis` |
| --- | --- | --- |
| `change.reverted` | `reverted`, with `acceptedAs` if it had been accepted | `change_reverted` |
| `change.resolved` merged (the latest resolution wins) | `accepted_untouched` or `accepted_after_edits` | `change_merged` |
| `change.resolved` closed | `rejected` | `change_closed` |
| final `succeeded` after an effector's `effect.succeeded` (not a merge that only joined the merge queue: its `result.status` is `queued`, and the queue's merge arrives as `change.resolved`) | accepted | `effect_applied` |
| final `succeeded`, approved by a person or auto-approved | accepted | `approval` |
| final `succeeded`, nothing approved or applied | accepted | `run_status` |
| final `rolled_back` | `reverted` | `run_status` |
| final `rejected` after a `reject` decision or an approval that expired as rejected | `rejected` | `approval` |
| final `rejected` otherwise | `rejected` | `run_status` |
| final `failed`, `canceled`, `expired` after an effector's `effect.succeeded` (the change landed, then the run ended another way) | accepted | `effect_applied` |
| final `failed`, `canceled`, `expired`, `no_op` | `abandoned` (`reason` = the status) | `run_status` |
| none of these | `pending` | `none` |

**Untouched or after edits.** The reference is, per stage, the first artifact version whose gate
pass was `satisfied`. `edits` counts:

- distinct artifact versions that gate passes saw after it, in the same stage;
- the merged (`change.resolved.artifactHash`) or applied (`effect.requested.artifactHash`) version,
  if no pass saw it;
- a merge whose head commit (`change.resolved.headSha`) no recorded artifact had, or whose
  `artifactHash` was recorded (`artifact.recorded`, `git.commit`) at a different commit: that
  head is a version nobody verified. A merge reported by `headSha` alone is matched to the
  recorded artifact at that commit. A run with no recorded git artifacts (an older log) can only
  compare hashes;
- approvers' `edit` decisions.

A clean rebase whose approval carried over (`approval.carried_over`) is the same version, not an
edit. `edits = 0` is `accepted_untouched`. If no pass was ever satisfied, the merged version is
compared with the last version a pass saw.

So for a **verify-only PR**: merged with no push after the passing pass is accepted untouched;
merged after more pushes is accepted after edits; closed is rejected; still open is pending.

`decidedBy`: `auto` after `approval.auto_approved`; `human` after a person approved, edited or
rejected, or merged or closed the change (a `change.resolved` with no `by` counts as a person);
`none` otherwise, including a merge by a bot.

### Events the ledger reads

`work_item.created`, `work_item.classified`, `run.created`, `run.status_changed`,
`stage.started`, `stage.completed`, `stage.retry_scheduled`, `gate.pass_started`,
`gate.result_recorded`, `gate.waived`, `gate.inconclusive_resolved`, `gate.pass_completed`,
`approval.requested`, `approval.decided`, `approval.auto_approved`, `approval.satisfied`,
`approval.carried_over`, `approval.expired`, `effect.requested`, `effect.succeeded`, and three added
for the ledger: `change.resolved`, `change.reverted`, `ledger.entry_imported`
(schemas/v1beta1/CHANGELOG.md). `change.*` events belong in the run's stream (`run:<id>`).

What the writers must do:

- The forge observer (P1-12's Action on `pull_request: closed`, P1-13's poller) writes
  `change.resolved` with the head's `artifactHash` when it can compute it, and `change.reverted`.
- The workflow engine (P1-33) writes `change.resolved` when a merge queue merges or closes a pull
  request its effector queued, and `change.reverted` when its own revert pull request merges
  (`detectedBy: observer`) or its 14-day revert watch finds a revert on the base
  (`detectedBy: revert_watch`).
- Verify-only intake sets the work item's `requester` to the PR author (`bot` or `user`), and gate
  passes on such PRs use `trigger: verify_only`. That is how `source` and `verifyOnly` are known.

## The projection

`ledgerStreamProjection` keeps one JSON row per physical stream. Pass the distinct
`LedgerStreamRow` values to `entriesFromStreams(rows, options?)`. Include work-item and import
streams alongside the run streams. Work-item intake can also live on a run stream. Explicit
classification takes precedence over the intake class. Run events for a given run belong to one
physical stream. If multiple streams supply conflicting intake or classification values for
one work item, the join orders those writes by HLC. To reproduce a different append order,
pass `options.compareEventOrder(leftEventId, rightEventId)` using store positions. Core supplies
no cross-stream append position to a projection reducer. A single import stream holds its winning
entry for each imported ID. Core serializes that row on an import, and only the run row on a run event.

`createIncrementalLedger()` provides an in-memory index. Feed events once in log order with
`index.apply(event)` and read sorted entries with `index.entries(options?)`. Updates touch only
the affected ID. Both readers take the same classifier and provenance options as `projectLedger`.

Existing domains can continue using the global `ledgerProjection`, `entriesOf(state)`,
`foldLedger(events)` and `projectLedger(events)`. Register the new projection under its own
name. Existing stores need to build the new stream rows from history during migration.
Core's version marker backfills global projections only.

Review timing uses the wall clock from each approval request to its human decisions. Successive
quorum votes extend the same window. A re-request starts a fresh window. Automatic approvals,
expiry and input questions contribute no time. Negative durations clamp to zero.

## Export and import

**Export** (`exportJsonl`): one entry per line, object keys sorted, lines sorted by id, a final
newline. Entries sharing an id are merged first. The same entries always give the same bytes.

**Import** (`parseJsonl`, then `planImport(current, incoming)`):

- A line that is not JSON or not a valid `LedgerEntry` is reported with its line number and
  skipped. So is an entry whose `id` is not `entryIdFor(runId)`: merging by id would let it
  replace another run's entry. `planImport` also refuses such entries (`report.rejected`), and
  the projection ignores a `ledger.entry_imported` that carries one.
- Entries with the same id merge by a **total order**: more final outcome first (`pending` <
  decided < `reverted`), then higher `version`, then later `updatedAt`, then the canonical JSON
  text. The merge keeps the greatest, so it is commutative, associative and idempotent:
  importing the same file twice, or overlapping files in any order, gives one result and never a
  duplicate.
- A **conflict** is the same id and version with different content. It is resolved by the same
  order and listed in `report.conflicts` (also within one file).
- `plan.changed` lists the incoming entries that changed the ledger. Append one
  `ledger.entry_imported` event for each (`importFacts`); the projection folds them in with the
  same order. Nothing outside the log is stored, so the ledger can always be rebuilt.

## Insights

`insights(entries, { from, to, top })` returns totals, one row per task kind, the top failure
fingerprints and the flaky tests. The window applies to `finishedAt` (or `updatedAt` while
pending): `from` inclusive, `to` exclusive.

| Metric | Definition |
| --- | --- |
| `runs`, `pending`, `outcomes` | Entries in the window, by outcome |
| `landed` | `accepted_untouched` + `accepted_after_edits` + `reverted` |
| `acceptance` | Shares of `landed`, in percent: untouched, after edits, reverted. Null if nothing landed |
| `acceptanceRate` | `landed` ÷ decided (not pending), in percent |
| `revertRate` | `reverted` ÷ `landed`, in percent |
| `costUsd` | All spend in the window, pending runs included |
| `costPerAcceptedUsd` | Spend on decided runs ÷ accepted runs (not reverted). Failed and rejected work is part of the price of accepted work; pending runs wait until decided |
| `autonomyPercent` | `decidedBy: auto` ÷ (`auto` + `human`), decided runs |
| `time.wallClockMs` | p50 and p90 over decided runs |
| `time.agentActiveMs` | p50 and p90 over decided runs that report it |
| `time.approvalLatencyMs` | p50 and p90 where a person decided: first `approval.requested` to the decision; for verify-only runs, the first satisfied pass to the merge or close |
| `time.humanReviewMs` | Sum of elapsed human approval windows, or null when no window was measured |
| `topFingerprints` | Per (gate, fingerprint): results, runs, task kinds, last seen. By count, then runs |
| `flakyTests` | Per (gate, test): runs, last seen. A gate flagged flaky without test names has `test: null` |

Percentiles are nearest-rank, the definition `apps/web/src/model/insights.ts` uses.

## Insights by group (Phase 2, P2-44)

`insightsByGroup(entries, { from, to })` gives the Insights v0 numbers (`summarize`) for each
directory group, over the entries whose `groups` name it. It is pure, like `insights`.

- An entry counts once in each group it names; a repeated name counts once. A run owned by two
  groups is in both, so the groups' `runs` add up to the memberships, not to the runs.
- An entry with no `groups` (solo mode, or written before Wave 4) is counted in `ungrouped`.
- Copies of one run's entry are merged first, so each run counts once.

`LedgerEntry.groups` is the directory groups owning the run's repository when the run was created:
the groups `run.created.groups` recorded in the start transaction, the same ones budget admission
checked. It is absent in solo mode, and empty when no group owns the repository. The reducer keeps
it in the run's facts; a later regrouping doesn't move it.

## The weekly findings report (Phase 2, P2-44)

The coordinator's timer (`wireFindings` in `packages/cli/src/up-findings.ts`) mines the last whole
week once it has ended, with `mineFindings`, and records one `findings.reported` in the stream
`findings`. Its helpers are here:

- `completedWeek(nowMs)`: the last whole week, Monday 00:00 UTC to the next Monday (exclusive).
- `findingsReportId(window)`: `findings_<from date>_<to date>`. One window is one report: the event's
  key comes from the id. The store answers a repeated append with the same content by the earlier
  event, and refuses other content under the key (`key-conflict`), so the window keeps one report.
- `findingsReportItem(row, { mine, audience? })`: the standalone `FindingsReportInboxItem` built from
  what the event records. The findings route serves it; it is never an `InboxItem`, since the
  report names no run.
