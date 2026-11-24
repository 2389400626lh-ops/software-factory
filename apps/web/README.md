# apps/web: UI prototype (P0-16b)

A clickable prototype of the factory UI on fixture data, composed from the vendored
[affectUI](https://www.affectui.com) items in `src/components/ui/`. It follows
[docs/ui/mockups-v0.html](../../docs/ui/mockups-v0.html) and §5.10 of the
[architecture plan](../../docs/architecture-plan.md). Nothing here talks to a server: a seeded fixture
client stands in for the coordinator behind the `FactoryClient` interface, which Phase 1 implements
over HTTP and server-sent events.

## Run it

```sh
bun install                      # at the repo root
source ~/.nvm/nvm.sh && nvm use  # Vite 8 needs Node ≥ 20.19; the repo pins Node 24
cd apps/web
bunx vite --port 59300           # http://127.0.0.1:59300
bunx vite build                  # production build into dist/
```

Tests for the model and the fixture client live in `test/` and run under both runners from the
repo root: `bun run test` (Vitest on Node) and `bun run test:bun`. `bun run check` runs lint,
typecheck, the affectUI license check and both test runs.

### Things to try

- **Keyboard triage** in Needs you: `J`/`K` move, `A` approves a low-risk row in one keystroke
  (medium and high open the decision view instead), `O` opens, `X` selects. Select a few rows to see
  the guarded bulk approve explain itself.
- **Friction by risk**: approve `#482` (low, one click), `Add a fail_to_pass pre-check` (medium:
  Approve stays disabled until you press `D` and open the diff), and `Bump RDS instance class` (high:
  diff, a typed reason, and a second approver; switch "Acting as" to Jun Kato for the second one).
- **Separation of duties**: switch "Acting as" (bottom of the nav, fixtures only) to Marco Rossi and
  open `#482`: he requested it, so he can't approve it. The Inbox drops it from his Mine view.
- **Stale approvals**: `#471` sits in "Changed since you approved" with its interdiff. Or approve
  `#482`, then ⌘K → "Simulate: agent pushes a new version of #482": the approval is struck out, the
  gates re-run, and the item comes back with an interdiff.
- **Live fanout**: `Speed up CSV parser` opens on its Fanout tab; candidate b5 finishes, a blackboard
  note arrives and the cost ticks.
- **Theme**: the sun/moon button in the top bar, or ⌘K → "Toggle light / dark".

## Screen map

| Route | Screen | affectUI items | Our pieces |
|---|---|---|---|
| (shell) | Nav, Team/Mine, running-now pill, ⌘K, theme toggle, toasts | segmented-control, running-now, command-menu, icon-button, kbd, tooltip, toaster | `shell/Shell.tsx`, `shell/RunningPill.tsx`, `shell/CommandPalette.tsx` (CommandMenu in a native modal `<dialog>`) |
| `/` | Needs you (Inbox): Approvals, Changed since you approved, Questions, Blocked | button, checkbox, kbd, dialog, text-area, empty-state, skeleton, toaster | `screens/InboxScreen.tsx`: rows, keyboard triage, bulk bar, answer/guide dialogs |
| `/runs` | Runs board grouped by state | card, segmented-control, skeleton | `screens/RunsScreen.tsx`, `components/bits.tsx` (StageRail, RunStateBadge, GateSummary) |
| `/runs?view=table` | Runs table with guarded bulk approve, retry, cancel | data-table (read only), button | bulk bar over `model/bulk.ts` |
| `/runs/$runId?tab=decision` | Decision view: binding (PR, commit, artifact hash, base), evidence above unverified claims, files, attempts, approvals, risk-tier friction | button, kbd, dialog, text-area, toaster | `screens/run/DecisionTab.tsx`, `DiffView` |
| `…?tab=fanout` | Live perf.optimize fanout: candidates, race, all generations, blackboard | parallel-attempts, fan-out-grid, segmented-control | `screens/run/FanoutTab.tsx` (candidate table) |
| `…?tab=artifact` | Artifact by type: diff, IaC plan, hypothesis board, yardstick, question (thin) | diff-timeline, badge | `screens/run/ArtifactTab.tsx` |
| `…?tab=gates` | Evidence blocks, re-run, waive (soft gates only, with a reason) | card, code-block, dialog, text-area | `screens/run/GatesTab.tsx` |
| `…?tab=approvals` | Quorum, exclusions, timeout ladder, audit trail (thin) | — | `screens/run/ApprovalsTab.tsx` |
| `…?tab=timeline` | Narrative / compact / raw | agent-trail, code-block, segmented-control | `screens/run/TimelineTab.tsx` |
| `…?tab=trace` | Time and cost per step | trace-waterfall, cost-waterfall | `screens/run/TraceTab.tsx` |
| `…?tab=sandbox` | Lease, take control, release (thin) | button | `screens/run/SandboxTab.tsx` |
| `/insights` | Cost per accepted outcome, autonomy %, approval latency, acceptance; recent effects | stat-card, trend-chart, change-summary, agent-ledger | `screens/InsightsScreen.tsx` over `model/insights.ts` |
| `/workflows` | Templates, gate pass rates, autonomy panel with kill switch (thin) | autonomy-dial, switch, card | `screens/WorkflowsScreen.tsx` |
| `/review` | Spot audits of auto-approved runs, judge calibration (thin) | review-center | `screens/ReviewQueueScreen.tsx` |
| `/work-items` | Work items with their runs (thin) | card | `screens/WorkItemsScreen.tsx` |
| `/runners`, `/connections` | Pools; integrations, with Connect for the blocked SRE run (thin) | card, badge, button | `screens/SettingsScreens.tsx` |

Routing is TanStack Router with code-based routes (`src/router.tsx`); the run tab and the runs layout
live in the URL.

## Layout of the code

```
src/
  model/        pure, tested logic; no React, no DOM
    types.ts      view-model types (see "Assumed read-model fields")
    approval.ts   binding to artifact hash, separation of duties, risk-tier friction, quorum
    bulk.ts       guarded bulk approve
    inbox.ts      Inbox derivation from runs, Team/Mine, sections, J/K/A/O/X triage helpers
    events.ts     RunEvent union and the reducer that folds events into a RunDetail
    states.ts     run/gate/stage states → semantic states; blocked reasons with owner and action
    insights.ts   cost per accepted outcome, autonomy %, latency percentiles, acceptance
  data/
    client.ts       the FactoryClient interface (the seam)
    fixtures.ts     seeded generator: named scenarios + seeded filler runs + an 8-week ledger
    fixture-client.ts  in-memory client; re-checks every decision with model/; plays a live script
    react.tsx       provider and hooks (load a snapshot, reload on events)
  styles/tokens.css  semantic states → affectUI colors, light and dark
  theme/            badge tones per state, theme and scope preferences
  components/bits.tsx  small pieces of ours (badges, stage rail, gate row, hash, diff view)
  screens/, shell/  the screens above
  components/ui/    vendored affectUI items: never edited here
```

The fixture client calls the same `checkApproval` and `checkBulkApprove` the UI uses to explain a
disabled button, so a decision the UI allows is exactly a decision the "server" accepts. The Phase 1
server should run the same functions (or their twins) on every decision.

## Semantic states and tokens

`src/styles/tokens.css` is the one place states get colors. Each value points at an affectUI token
(`--aui-success`, `--aui-danger`, …) with affectUI's own default as the fallback, in both themes, so
the app and the vendored components always agree.

| State | affectUI color / Badge tone | Glyph | Used for |
|---|---|---|---|
| pass | success | ✓ | gate passed or waived, run succeeded |
| fail | danger | ✕ | mandatory gate failed, run failed/rejected/expired |
| waiting | warning | ● | a person is needed: approval, question, advisory finding, inconclusive |
| blocked | danger, dashed edge | ⊘ | run blocked or stalled |
| stale | purple | ↻ | an approval no longer matches the artifact |
| running | info, live dot | ◌ | queued, running, verifying, applying |
| neutral | neutral | – | skipped, canceled, no-op |

Color is never the only signal: every state has a glyph or a word. Theme follows `data-theme` on
`<html>` (what the affectUI items read too), defaults to the system preference, and is remembered in
localStorage when available. Focus rings are visible on everything we draw; affectUI items bring
their own. Our own motion (the pulse, row transitions) stops under `prefers-reduced-motion`; affectUI
items handle it themselves.

## Assumed read-model fields

P0-01 is defining the read models in parallel. These local types are named after them; switch to the
generated types from `packages/contracts` when they land. Fields the prototype relies on:

**InboxItem** (`model/types.ts`, derived by `deriveInbox()`): `id` (`section:runId`), `section`
(`approvals | stale | questions | blocked`), `runId`, `title`, `template {name, version}`, `risk`,
`state`, `stages[]`, `gates {passed, total, advisoryFindings, failing}`, `costUsd`, `agentMinutes`,
`assigneeIds[]` (who must act; drives Mine), `artifactHash` (what A approves), `quorum {have, need,
group}`, `escalateAt`, `expireAt`, `blocked {reason, ownerId, detail}`, `question {text, askedAt,
askedBy}`, `interdiff {fromHash, toHash, added, removed, files, why, diff}`, `since`.

Assumption worth checking: the prototype derives the Inbox from runs on the client. A server read
model should produce the same rows, including one row per (run, section), so a person whose approval
went stale sees "Changed since you approved" while the other approvers still see a normal approval.

**RunSummary**: `id`, `template`, `domain`, `title`, `workItem {id, source, ref}`, `state` (all §2.4
states), `blocked`, `risk`, `requesterId`, `startedById`, `lastPusherId`, `stages[] {id, kind, state,
note?, attempts?}`, `gates` (counts for the current artifact version only), `costUsd`,
`agentMinutes`, `wallMinutes`, `startedAt`, `updatedAt`, `autonomy (approve | shadow | auto)`,
`parentRunId`, `artifactHash`, `eligibleApproverIds` (needed for bulk approve from a list without
loading each run).

**EvidenceCard**: `gate`, `kind` (§2.2 kinds), `enforcement`, `result` (§2.2 results plus `pending`
and `running`), `summary`, `detail`, `findings[]`, `artifactHash` (results for older hashes are kept
but don't count), `durationMs`, `flaky`, `waiver {by, reason}`.

**RunDetail** (no P0-01 equivalent named yet) adds: `artifact {type, hash, patchId, pr {number,
headSha}, base {ref, sha}, version}`, `evidence[]`, `claims[]`, `files[]`, `attempts[]`,
`approvals[] {approverId, decision, artifactHash, patchId, at, reason, channel}`, `policy {groupLabel,
eligible[], required, exclude[], remindAt, escalateAt, expireAt}`, `timeline[]`, `trace` (span tree),
`fanout` (perf.optimize candidates and blackboard), `question`, `interdiff`, and type-specific
`plan`, `hypotheses`, `sandbox`.

**RunEvent** (`model/events.ts`) is the UI-side event union the SSE stream would carry:
`run.state_changed`, `artifact.version_created`, `gate.result`, `approval.recorded`,
`question.answered`, `fanout.candidate_updated`, `blackboard.noted`, `cost.updated`,
`artifact.viewed`, `timeline.appended`. These are UI read-side events, not the P0-01 event catalog;
map them when the catalog lands.

## Decisions taken here

- **Diff view**: a plain unified-diff view of our own plus affectUI's DiffTimeline, rather than
  porting T3 Code's diff panel (Tailwind + Base UI). Enough for the prototype; revisit in Phase 1 for
  inline comments sent back to the agent.
- **Approval friction lives in the model**, not in a component. ApprovalCard isn't used: its Approve
  can't be disabled or gated on "diff opened" or a typed reason, and it binds ⌘Enter to approve. Our
  action bar is closer to the mockup and explains every blocker.
- **"Opened the diff"** is recorded per person and per artifact hash (`artifact.viewed`), from the
  diff dialog or the Artifact tab. Opening an older version's diff doesn't count.
- **High risk** also requires the diff to be opened (friction is cumulative: low < medium < high).
- **Bulk approve** also refuses rows with advisory findings, since an advisory finding is what moves
  an auto-approval to a person (§2.2); and rows the person couldn't approve alone.
- **Blocked** uses the danger color with a dashed edge and its own glyph, so it reads differently
  from fail without a seventh color. **Stale** uses purple (the mockup used amber), so it doesn't
  look like "waiting on you".
- **Autonomy dial mapping** (Workflows): level 0 = approve, 1 = auto for safe actions, 2 = auto for
  everything not locked. Protected paths are always locked, and the kill switch forces level 0.
- **JudgeBracket** isn't used: perf.optimize selects by a Pareto front, not a pairwise judge. It fits
  a design-variant pack later.

## Open questions

1. Should the Inbox read model be computed on the server (one row per person and section) or on the
   client from run summaries? The prototype does the latter; the former scales to large teams.
2. Does opening the Artifact tab count as "opened the diff" for medium risk, or must every changed
   file be scrolled through? The prototype counts opening the tab or the diff dialog.
3. Who may approve a run its requester started on someone else's behalf (`requester` vs
   `run_starter`)? Both are excluded by default here, as §2.3 says.
4. For high risk, should the second approver see the first approver's reason before deciding? The
   prototype shows it in the Approvals tab's audit trail.
5. Pausing from the running-now pill maps to the `paused` state with the sandbox released; is a human
   pause a real transition in the P0-12 state machine, or only `take_over`?
6. Team/Mine on the Runs screen filters to runs you requested or may approve; is that the right
   definition of "mine" for runs (vs. only the Inbox)?
7. The gate pass rates on Workflows and the review queue items are static fixtures; Phase 1 needs
   read models for them.

## Notes on the vendored components

No vendored file needed a change. Things a Phase 1 author should know:

- `DataTable` treats `rows` as initial state. The Runs table remounts it (by `key`) when a row's state
  or gate count changes.
- `RunningNow` always shows Pause/Resume on running rows; we map them to `pause`/`resume` actions.
- `ParallelAttempts` scores are integers 0–100; the fanout's Race view shows "% faster than
  baseline", with the exact speedup in the note.
- `Button` animates its label when it mounts; headless screenshots with short virtual time can catch
  it mid-fade.
- Headless Chrome on macOS won't lay out narrower than 500px; use device emulation to check phones.
