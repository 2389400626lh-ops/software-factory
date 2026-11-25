# @agentrail/budgets

Run budget enforcement math and pre-run cost/duration estimation for the software factory (Milestone 1b, P1-24). Implements `BudgetPolicy` and `CostEstimator` from [`packages/workflow/src/contract.ts`](../workflow/src/contract.ts).

## Exports

- `budgetPolicy(): BudgetPolicy`
  - `status(limits, spent, startedAt, now)` sums `spent` (`Usage[]`): its cost, and its active time as `elapsedMs` (the sum of `Usage.activeMs`, "time spent working, excluding waits on people"), resolving `max_cost_usd` and `max_minutes` / `max_hours`. Time spent waiting for a person (a plan approval, a review, a question) uses none of the time budget, and `startedAt`/`now` don't enter the sum; an attempt in flight is bounded by the `maxMinutes` `remaining` gave it. A usage record without `activeMs` adds no time. Exact on boundaries (`spentUsd >= limitUsd` → `exceeded: "cost"`, `elapsedMs >= limitMs` → `exceeded: "time"`). When both are reached at once, `"cost"` is reported.
  - `remaining(limits, status)` computes `{ maxCostUsd?, maxMinutes? }` for `AgentStageRequest.limits`. When `status` already carries a run-level limit and `limits` supplies a tighter per-stage cap, the smaller of the remaining run budget and the stage cap is returned.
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
