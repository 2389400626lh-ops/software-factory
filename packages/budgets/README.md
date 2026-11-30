# @agentrail/budgets

Run budget enforcement math and pre-run cost/duration estimation for the software factory (Milestone 1b, P1-24). Implements `BudgetPolicy` and `CostEstimator` from [`packages/workflow/src/contract.ts`](../workflow/src/contract.ts).

## Exports

- `budgetPolicy(): BudgetPolicy`
  - `status(limits, spent, startedAt, now)` sums `spent` (`Usage[]`): its cost, and its active time as `elapsedMs` (the sum of `Usage.activeMs`, "time spent working, excluding waits on people"), resolving `max_cost_usd` and `max_minutes` / `max_hours`. Time spent waiting for a person (a plan approval, a review, a question) uses none of the time budget, and `startedAt`/`now` don't enter the sum; an attempt in flight is bounded by the `maxMinutes` `remaining` gave it. A usage record without `activeMs` adds no time. Exact on boundaries (`spentUsd >= limitUsd` → `exceeded: "cost"`, `elapsedMs >= limitMs` → `exceeded: "time"`). When both are reached at once, `"cost"` is reported.
  - `remaining(limits, status)` computes `{ maxCostUsd?, maxMinutes? }` for `AgentStageRequest.limits`. When `status` already carries a run-level limit and `limits` supplies a tighter per-stage cap, the smaller of the remaining run budget and the stage cap is returned.
- `admit(input): BudgetAdmission` (P2-08, `BudgetPolicy.admit`) decides whether a run may start under its spend windows. It is pure: the engine calls it inside the transaction that starts the run (P2-40).
  - Scopes are checked in this order, each daily then monthly, and the first window the run would go over is reported (`{ ok: false, scope, window, limitUsd, spentUsd, reservedUsd }`):
    1. `workflow`: the repository's `budgets.workflows[name]`, over that repository's runs of the workflow;
    2. `group`: each group in `input.groups` (the groups owning the repository), over every run whose spend was recorded with that group;
    3. `factory`: the repository's `budgets.daily` / `budgets.monthly`, over that repository's runs.
  - A window is the UTC day or the UTC calendar month containing `now`, with the start inclusive and the end exclusive. It holds its spend deltas in the window, plus what every open reservation in the scope still holds: `max(usd - spentUsd, 0)`, whichever day the run was admitted. So a run that crosses midnight counts in each day what it spent in it, and keeps holding its unspent estimate.
  - A run starts when `spentUsd + reservedUsd + expectedUsd` is not over the limit. A run may fill a window exactly; a run with no `expectedUsd` takes nothing over, so it may start at the limit.
  - An admitted run returns `reservation: { usd, scopes }`, where `usd` is `expectedUsd` (0 without one) and `scopes` lists the scopes that have a limit. Record it with `openReservation(run, admission)`.
  - Fails closed: a limit that isn't a number of at least 0 refuses every run in its window; a NaN or negative estimate counts as 0; an infinite estimate is over any limit.
- `openReservation(run, admission)`: the reservation an admitted run holds, with `spentUsd` 0.
- `recordSpend(reservations, deltas)`: adds each delta to its run's `spentUsd`. Pass each delta once: a reservation keeps no ids.
- `release(reservations, runId)`: removes a finished run's reservation. A run holds nothing once it ends; its spend stays in the windows.
- Spend deltas (`SpendDelta`, from `@agentrail/workflow`). Windows sum increments, never cumulative totals.
  - `usageSpendDeltas(records)`: one delta per usage record (a stage attempt's `Usage`), with the id of the event that recorded it. A repeated id is counted once.
  - `ledgerSpendDeltas(entries, usageDeltas, groupsOf)`: for each finished ledger entry (the highest version of each id), the part of its run's `cost.usd` that the usage deltas don't cover, as one delta with id `ledger:<entry id>` at `finishedAt`. Pending entries add nothing. This covers runs whose usage events this node doesn't hold, such as an imported ledger.
  - `spendDeltas({ usage, ledger?, groupsOf })`: both together, each id once. A run with usage records and a ledger entry is counted once.
  - Costs that are negative, NaN or infinite count as nothing, as in `status`.
  - `utcDayWindow(now)`, `utcMonthWindow(now)`: the UTC windows `admit` uses.
- `costEstimator({ prices?, minHistoryRuns?, stageAssumptions? }): CostEstimator`
  - `estimate(input)` returns a `CostEstimate` (`usd`, `minutes`, `basis`, `byStage`).
  - **History (class):** with at least 5 finished (`outcome.value !== "pending"`) runs of the same workflow name and task class (classified via `@agentrail/ledger`'s `classifyTask`), computes 10th / 50th / 90th nearest-rank percentiles (`@agentrail/ledger`'s `percentile`), `basis: { kind: "history", runs, class }`. Minutes are active agent time (`time.agentActiveMs`), the unit the time budget counts; a run that recorded only its wall clock (which holds its waits for people) doesn't count toward the minutes, and with none that measured active time the minutes come from the stage-kind assumptions.
  - **History (widened):** with fewer than 5 runs in the task class (or an unclassified work item), widens to all finished runs of the workflow across classes, `basis: { kind: "history", runs }`.
  - **Price fallback:** with fewer than 5 finished runs for the workflow, multiplies list prices (`PriceTable`, supplied via `factory up --prices <file>` — no built-in prices are shipped; see [`packages/model-proxy/README.md`](../model-proxy/README.md)) by `DEFAULT_STAGE_ASSUMPTIONS` with a `0.5×`–`2×` uncertainty range and an explanatory `basis: { kind: "prices", note }`. Exact ids and `vendor/prefix*` wildcards match both qualified (`anthropic/claude-sonnet-5-5`) and bare (`claude-sonnet-5-5`) model names.
  - **`byStage`:** uses per-stage medians when ledger entries carry optional `byStage` breakdowns, and allocates expected cost and minutes proportionally from stage-kind assumptions and list prices otherwise.

## Default per-stage-kind assumptions

| Stage kind | Input tokens | Output tokens | Minutes |
|---|---:|---:|---:|
| `agent` | 150,000 | 6,000 | 8.0 |
| `gate` | 0 | 0 | 2.0 |
| `approval` | 0 | 0 | 0.0 |
| `effect` | 0 | 0 | 0.5 |
| `verify_live` | 0 | 0 | 5.0 |
| `spawn` | 0 | 0 | 0.5 |
| `wait` | 0 | 0 | 1.0 |
| `fanout` | 450,000 | 18,000 | 12.0 |
| `loop` | 450,000 | 18,000 | 20.0 |

## Hosted metering integration

- Pin each version in `createModelPriceCatalog`. Call `rateModelObservation` from the platform proxy with authoritative provider token classes and metadata for the selected credential. Keep unresolved observations pending for settlement. `accountRef` identifies the actual provider billing account across all participating scopes.
- Use `computeMeterRow` with a stable reference to the fenced allocation-to-release interval. For storage, write verified creation and final deletion facts under the physical owner project, and write one byte-time charge per generation and configured UTC close. Keep the original physical event time and generation on replay. Use `rateStorageByteTime` with the configured storage rate.
- Apply `METERING_SCHEMA_SQL` with hosted team policies on both tables. Bind `appendMeterRow` to one team transaction and roll it back on write failure. When deriving a fact from a journal row, pass the transaction's `get` operation alongside the metering writes and supply `{ kind, key, destination }` for the physical source row. Pass the fact with its original billing attribution. The writer reads migration provenance before inserting the fact and marks archived facts in the destination. Grant the metering writer insert/read privileges on usage facts. Bind outbox delivery to exclusive per-key ownership across the attempt, network call and acknowledgement. A dispatcher can use a session-level lock while committing the attempt marker before contacting the sink. An unknown receipt outcome stays pending for settlement.
- Close against independent provider statements and physical inventories with `reconcilePeriod` using the billing interval's boundaries. For late adjustments load all eligible original rows for that provider account, product and billing period before allocating. Re-run the applicable close after posting those scoped deltas. Keep archived imports outside the destination settlement inputs.
