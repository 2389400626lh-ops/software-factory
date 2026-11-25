# P0-14a: review of the durable core and the run state machine

- **Scope:** `packages/core` and `packages/store` (P0-02), `packages/runs` (P0-12; since retired in Phase 1 and replaced by `packages/workflow`), as merged on `main` at `7a3072c`.
- **Reviewer:** Claude Fable 5.2, for the lead to triage. No code under review was changed.
- **Date:** 2026-11-24.

## Summary

The transaction boundary, receipts, effect recording, timers, replay and lease fencing against stale holders all do what the READMEs say. The approval binding in the run machine also holds: 80,000 random walks found no way to reach `approved` or `applying` without a quorum on the current hash and cleared mandatory gates.

Two problems should be settled before Phase 1 builds on these seams:

1. **CORE-01.** Once a stream has been leased, the engine rejects every unfenced command on it, permanently. The coordinator cannot record `lease_expired`, a requester's cancel or an approver's approval on a run stream that a worker ever leased.
2. **RUNS-01.** After the effector has applied the artifact, a run can still end `expired`, `canceled` or `rejected`, with no rollback. One path needs no bad actor: a live gate returns `inconclusive` and nobody answers before the deadline.

Six medium findings follow, then four low ones and two on test strength.

## Findings

| ID | Severity | Finding |
|---|---|---|
| CORE-01 | high | A stream that was leased once never accepts an unfenced command again |
| RUNS-01 | high | A run whose effect is applied can end `expired`, `canceled` or `rejected` |
| CORE-07 | medium | Each event parses and rewrites every projection in full; the run adapter keeps all runs in one |
| CORE-02 | medium | One too-high clock reading freezes lease time, so leases stop expiring |
| CORE-03 | medium | One timer whose fact is rejected blocks every later timer in the store |
| CORE-04 | medium | One peer event at the top of the HLC range stops all local writes |
| CORE-08 | medium | An ingested peer event can grant an approval as any user |
| RUNS-02 | medium | The gate retry cap does not bound verification rounds |
| RUNS-03 | medium | Deadlines are checked against a time taken from the command body |
| CORE-05 | low | A result or body containing `-0` is refused as lossy, and the effect repeats without limit |
| CORE-06 | low | Effects are delivered in key order, not commit order |
| RUNS-04 | low | The last pusher can waive a gate on their own artifact |
| RUNS-05 | low | A shadow gate that has not reported can fail the run |
| TEST-01 | test | The run property test restates the implementation's own guard and reaches 47 of 97 edges |
| TEST-02 | test | The core property test is 24 fixed cases; several error paths are never asserted |

### How to run the proofs

Each proof is an `it.skip` tagged `// REVIEW P0-14a: <id>`, in two files:

- `packages/core/test/review/p0-14a-core.test.ts`
- `packages/runs/test/review/p0-14a-runs.test.ts`

To see one fail, change `it.skip(` to `it(` on that test. To see all of them fail:

```sh
sed -i '' 's/it\.skip(/it(/' packages/core/test/review/p0-14a-core.test.ts packages/runs/test/review/p0-14a-runs.test.ts
bun run test packages/core/test/review packages/runs/test/review   # Node: 17 failed
bun test packages/core/test/review packages/runs/test/review       # Bun: 17 fail
git checkout packages/core/test/review packages/runs/test/review
```

I ran all 17 un-skipped on Node 24 and on Bun 1.2.15. Each fails on the assertion it is meant to fail on. They use in-memory SQLite because none depends on the backend.

---

### CORE-01 (high): a stream that was leased once never accepts an unfenced command again

**Where:** `packages/core/src/leases.ts:31-41`, called from `packages/core/src/engine.ts:113`.

**What is wrong.** `permits` returns false for any command without a fence when the stream has a lease row. Lease rows are never removed: there is no release, and expiry leaves the row in place. The engine has no way to tell a worker command from a coordinator or user command, so the rule "once leased, every worker command needs a fence" becomes "once leased, nothing unfenced is ever committed here again".

**Failure scenario.** A worker leases `run:example` and does its work with a fence. From then on, on that stream:

- the requester's `cancel` returns `stale-fence` while the worker keeps renewing, so a running run cannot be canceled
- after the lease lapses, the coordinator's own `lease_expired` returns `stale-fence`, so the run can never become `stalled`
- an approver's `approve`, days later, returns `stale-fence`

I reproduced all three with the real `runDomain` on the engine. Only `fireTimer` and `dispatch` completions get through, because they skip the check. The one workaround is for the coordinator to claim the lease itself after it lapses, which does not help while a worker holds it.

**Proof.** `CORE-01` in the core review file: claim, let the lease lapse, send an unfenced command. Expected `{ ok: true }`, got `stale-fence`.

**Suggested fix.** Decide who may write to a leased stream. One shape: `handle(command, { fence })` for worker transport and `handle(command, { authority: "coordinator" })` for the API and the scheduler, with the second never exposed to workers. Add `leases.release(fence)` so a finished stage hands the stream back. If the intent is that a lease covers only a stage's work, key the lease by something narrower than the stream.

---

### RUNS-01 (high): a run whose effect is applied can end `expired`, `canceled` or `rejected`

**Where:** `packages/runs/src/transitions.ts:5-17` (`verifying_live` is cancelable), `:47` (reject from `blocked` and `awaiting_input`), `:64-67` (expiry from `awaiting_input`, `paused`, `blocked`); `packages/runs/src/machine.ts:236-239`, `:267-270`.

**What is wrong.** The side states `awaiting_input`, `paused` and `blocked` keep their normal exits when they were entered from `verifying_live`. So does `verifying_live` itself for `cancel`. Nothing remembers that the effect is already applied.

**Failure scenarios**, all after `effect_completed`:

1. A live gate reports `inconclusive`. The run waits for a person. Nobody answers within `waitMs`. `timer_fired` moves it to `expired`. The change stays merged, the live check never resolved, and no rollback starts.
2. The requester sends `cancel` during `verifying_live`. The run ends `canceled`.
3. A live gate errors twice, so the run is `blocked: gate_error`. The requester sends `reject`. The run ends `rejected`.

In each case the ledger records an outcome that means "nothing was applied" for a change that is live. Earned autonomy (§5.5) is promoted and demoted from that record.

**Proof.** Three tests tagged `RUNS-01`. The model explorer described under "What I checked" reached these three terminals about 150 times in every 40,000 walks.

**Suggested fix.** Track that the effect is applied (a flag, or derive it from `resume`). After that point allow only `succeeded`, `rolling_back` → `rolled_back`, and `failed`. Make expiry of a post-effect wait go to `rolling_back` or to a blocked state with an owner, and refuse `cancel` and `reject`.

---

### CORE-07 (medium): each event parses and rewrites every projection in full

**Where:** `packages/core/src/engine.ts:26-47`; `packages/runs/src/adapter.ts:23-35`.

**What is wrong.** A projection is one JSON value in one row. `append` loads and parses every projection, reduces, and writes every projection back, for every event. A command that emits nothing still pays the load. The run adapter's only projection is `Record<stream, Run>` holding every run ever created, so the cost of any event grows with the total number of runs.

**Measured** (Node 24, in-memory SQLite, runs with 8 gates, about 900 bytes each):

| Runs in the store | Projection size | Time per event | Time per rejected command |
|---|---|---|---|
| 100 | 0.1 MB | 1.2 ms | 1.1 ms |
| 1,000 | 0.9 MB | 10.8 ms | 2.2 ms |
| 3,000 | 2.7 MB | 31.8 ms | 6.4 ms |
| 6,000 | 5.4 MB | 68.7 ms | 13.3 ms |

Growth is linear per event, so quadratic overall. On Postgres every transaction also takes one global advisory lock, so this is the write throughput of the whole factory: about 14 events per second at 6,000 runs, before fsync and network.

**Proof.** `CORE-07` counts bytes written to the projection bucket for one event on one stream, before and after 1,000 other streams exist. Expected under 10×, got about 1,000× (11,904 bytes against 11).

**Suggested fix.** This is in the `Domain` interface, which P0-12 already builds on, so decide it before more reducers are written. Give projections a key: `reduce(state, event)` over the row for `event.stream` (or a key the projection derives), stored one row per key. Global read models can then be separate projections fed from the same events.

---

### CORE-02 (medium): one too-high clock reading freezes lease time

**Where:** `packages/core/src/leases.ts:10-16`, used at `:40` and `:49`.

**What is wrong.** `clock/lease-time` stores the highest wall time any lease operation has seen, and that value is used as "now" whenever the real clock is behind it. This is what stops a backward step from reviving a lease. It also means a single reading that is too high stays "now" until the real clock catches up. A lease granted in that window expires at `frozen + ttl`, and `frozen` does not move.

**Failure scenario.** A laptop boots with a wrong RTC a day ahead, a worker renews, NTP corrects the clock. For the next day every lease claimed in that store outlives its TTL. A worker that dies leaves its stream `busy` for up to a day. The same happens with two coordinators on one Postgres store when one clock runs ahead and that process stops. `promote()` is the only way out, and it drops every lease.

**Proof.** `CORE-02`: after a spike to 10¹² and a correction, a 10 ms lease is still `busy` 60 seconds later.

**Suggested fix.** Keep the watermark for the backward-step case, but do not let it define new deadlines. Options: reject or clamp a reading more than a bound ahead of the previous one, or store each lease's deadline against a monotonic counter that only this store advances by observed elapsed time.

---

### CORE-03 (medium): one timer whose fact is rejected blocks every later timer

**Where:** `packages/core/src/engine.ts:60-63` (enqueue checks only that the fact is JSON), `:162-171` (`fireTimer`); `packages/store/src/index.ts:66-77` (`next` always returns the earliest row).

**What is wrong.** A timer's fact goes through `accepts` and the envelope check only when it fires. If that check fails, `emit` throws, the transaction rolls back, and the row is still the earliest due row. Every later `fireTimer` call picks the same row and throws again. All timers behind it wait forever: approval expiry, lease expiry and budget limits for every run in the store.

**Failure scenario.** A domain schedules an approval-expiry timer. A deploy two days later tightens that event's validator or bumps its `typeVersion`. When the timer comes due, the scheduler loop throws on every poll and no other timer fires. A plain domain bug has the same effect, discovered only at the due time.

**Proof.** `CORE-03`: a bad timer due at 150 and a good one due at 200; after five polls at time 1000 the good one has not fired.

**Suggested fix.** Validate the fact at enqueue with the same check `emit` uses, so a bad timer fails the command that schedules it. For facts that become invalid later, catch the failure in `fireTimer`, mark the row failed (or defer it as effects are deferred) and move on.

---

### CORE-04 (medium): one peer event at the top of the HLC range stops all local writes

**Where:** `packages/core/src/engine.ts:48-49` (watermark), `:129-151` (`ingest`); `packages/core/src/clock.ts:20-29`.

**What is wrong.** `ingest` accepts any well-formed peer clock and makes it the local watermark. The README lists "maximum acceptable clock skew" as open. The sharp edge is at the ceiling: after ingesting `8640000000000000-9999999999-peer`, there is no larger value, and every local `emit` throws `HLC exhausted`. That covers commands, timer firings and effect results, so effects are also redelivered without end. The watermark is durable, so a restart does not help.

Short of the ceiling the damage is quieter: a peer one year ahead drags every later HLC in this store, and in every store that ingests from it, a year ahead for good. The HLC then no longer tracks physical time.

**Failure scenario.** One peer with a corrupt clock, or one hostile event on a channel the sync layer trusts, stops the coordinator.

**Proof.** `CORE-04`: ingest succeeds, the next `handle` throws `RangeError: HLC exhausted`.

**Suggested fix.** Bound the skew in `ingest`: reject a peer clock more than a configured interval ahead of the local wall clock. That needs the engine's `clock`, which `ingest` already has in scope.

---

### CORE-08 (medium): an ingested peer event can grant an approval as any user

**Where:** `packages/core/src/engine.ts:129-151` and `:43-50`; `packages/runs/src/adapter.ts:14-33`; `packages/runs/src/machine.ts:371-375`.

**What is wrong.** `ingest` folds an accepted peer event into the projections. The run reducer authorizes by the actor written in the envelope and never looks at the origin node. So an event from node `laptop-7` that says `approval.granted` by user `bob` approves the run. The same holds for `artifact.submitted` by a system actor and `effect.started` by an effector. I reproduced the approval through the real engine: the run went from `awaiting_approval` to `approved` with a valid `approvalId`.

The README calls `ingest` "a trusted replication interface", so this is a documented stance, not an oversight. I list it because §5.9 says "Approvals are sequenced only by the coordinator" and has the coordinator ingest worker streams, and today no seam can enforce that: `ingest(event)` takes no sender identity and no policy, and the reducer cannot tell a local decision from a replicated one.

**Proof.** `CORE-08` (in the runs review file, because it needs the run reducer) does what `ingest` does: `accepts`, then `reduce`. Expected `awaiting_approval`, got `approved`.

**Suggested fix.** Decide before Phase 2 which of two models applies. Either workers only send commands and `ingest` is used solely between coordinator replicas, in which case say so in §5.9. Or the coordinator ingests worker streams, in which case `ingest` needs the authenticated sender and a per-domain rule for which event types and actors a peer may originate.

---

### RUNS-02 (medium): the gate retry cap does not bound verification rounds

**Where:** `packages/runs/src/machine.ts:102-117` (`submit` is allowed in `blocked: gate_failed`), `:76-84` (`failure`).

**What is wrong.** When retries are used up the run blocks as `gate_failed`. §5.5 gives the requester four options there: guidance, takeover, waiver, reject. The machine also accepts a plain `submit` in that state, from the same system actor that reports agent submissions, and does not count it. Each new artifact gets a full gate pass, fails, and blocks again, ready for the next `submit`.

**Failure scenario.** With `max_gate_retries: 1`, ten consecutive submit-and-fail rounds are all accepted with no human command in between. Whether the agent can still push while blocked is up to the coordinator, but the cap is supposed to live in the state machine, where the agent cannot argue with it.

**Proof.** `RUNS-02`: expected 2 rounds, got 10. The existing property "fix rounds stop on the first repeated fingerprint or exhausted budget" returns at the first block, so it never tests that the block holds.

**Suggested fix.** In `blocked: gate_failed`, accept `submit` only after `guide` or `take_over`, which already move the run to `running`. If a person's push while blocked should count as a takeover, record it as one.

---

### RUNS-03 (medium): deadlines are checked against a time taken from the command body

**Where:** `packages/runs/src/machine.ts:318-331`; `packages/runs/src/adapter.ts:36-42`.

**What is wrong.** `at` comes from the command body. The machine checks it only against the snapshot (`at >= s.at`) and the deadline. The adapter passes the body through, and `decide` is given no trusted time. Two consequences:

1. **Backdating.** A wait has lapsed but `timer_fired` is not recorded yet, which is normal since timers can be late. An approval stamped with the honest time is refused. The same approval stamped with `s.at` is accepted.
2. **Freezing.** One command stamped far in the future (a clock fault, or a client-chosen value) sets `s.at` there. Every later command, including the requester's `cancel` and the expiry timer, is refused until real time catches up.

A backward step of the coordinator's clock has a milder form of the second effect: commands are refused until the clock passes `s.at`, and each refusal is a silent empty receipt.

**Proof.** Two tests tagged `RUNS-03`. A fix needs a trusted time to reach `decide`, which changes how the tests call it, so adapt them to the new seam.

**Suggested fix.** Have the engine stamp the time: pass its clock reading to `decide` as command metadata, next to the actor, and have the adapter overwrite or drop the body's `at`. Bound how far `at` may run ahead of `s.at`.

---

### CORE-05 (low): `-0` is refused as lossy, and the effect repeats without limit

**Where:** `packages/core/src/engine.ts:11-16`, hit at `:110` and `:189-196`.

**What is wrong.** `encode` rejects any value that changes across a JSON round trip. `JSON.stringify(-0)` is `"0"`, so `-0` fails, yet `JSON.parse("-0")` produces `-0`. A value parsed from valid JSON text can therefore fail the "lossless JSON" check. An object with an `undefined` field fails the same way.

**Failure scenario.** A receiver returns a parsed HTTP body containing `"delta": -0`. The external call has happened. The result transaction throws, the outbox row stays pending, and the call is made again on every visibility window. The success can never be recorded. A command body with `-0` makes `handle` throw instead of returning an error value.

**Proof.** Two tests tagged `CORE-05`: three polls make three external calls and record nothing.

**Suggested fix.** Normalize instead of rejecting: store `JSON.parse(JSON.stringify(value))` after checking only for values JSON cannot carry at all (`NaN`, `Infinity`, functions). For an effect result that still cannot be stored, record a failure event and finish the row, so the call is not repeated.

---

### CORE-06 (low): effects are delivered in key order, not commit order

**Where:** `packages/core/src/engine.ts:58` (`due: 0` for every new effect); `packages/store/src/index.ts:66-77`.

**What is wrong.** New effects all have `due = 0` and are claimed by `(due, key)`. Delivery order is the string order of the keys: `send-a:10` goes before `send-a:2`. A retried effect has a later `due`, so it also waits behind every new effect. Under steady load an effect with a late-sorting key can wait indefinitely. Key order may also follow the Postgres collation, which I did not test, so the two backends could disagree.

**Proof.** `CORE-06`: eleven effects are delivered as 1, 10, 11, 2, 3, …

**Suggested fix.** Order by an enqueue sequence: set `due` to the commit time, or add a monotonic column and sort by it.

---

### RUNS-04 (low): the last pusher can waive a gate on their own artifact

**Where:** `packages/runs/src/machine.ts:203-217`.

**What is wrong.** `waive` excludes the requester and the agent, which is exactly what §5.5 says. §2.3 also excludes the last pusher and the starter from approving. An override actor who pushed the failing commit can waive the gate that failed on it. This is a gap in the plan's wording as much as in the code.

**Proof.** `RUNS-04`.

**Suggested fix.** Apply the same exclusions to `waive` as to `approve`, and state it in §5.5.

---

### RUNS-05 (low): a shadow gate that has not reported can fail the run

**Where:** `packages/runs/src/machine.ts:131-139` (tier guard), `:157-158` (missing gate).

**What is wrong.** The tier guard counts shadow gates. While a cheaper shadow gate is pending or retrying, a mandatory gate's result in a later tier is dropped. If the coordinator then closes the pass, the mandatory gate is failed as `missing:<gate>` and an agent retry is spent. §2.2 says a shadow gate is recorded only.

**Proof.** `RUNS-05`: with a tier-0 shadow gate silent, a tier-1 `hard_mandatory` pass is dropped and `finish_verification` sends the run back to `running` with `retries: 1`.

**Suggested fix.** Ignore shadow gates in the tier guard.

---

### TEST-01: the run property test restates the implementation's own guard

**Where:** `packages/runs/test/properties.test.ts:95-165`.

- **The checked property is true by construction.** "All reachable statuses admit only legal edges" asserts that the new status is in `transitions[cmd][from]`. `transition()` already returns null unless that holds (`machine.ts:358`). The test can only fail if that one line is deleted.
- **The generator cannot reach the interesting states.** I re-ran its generator with edge counting. At the configured 30 runs it exercises 47 of the 97 edges in the table. At 5,000 runs it levels off at 62. Only 2.1% of generated commands are accepted. `apply`, `waive`, `resolve_gate`, `guide`, `take_over`, `select` and `iterate` are never accepted. The reasons: the only gate result generated is `pass`, the only hashes are `a` and `b`, no effector actor is generated, and the one override actor (`carol`) is not among the actors.
- **No invariant about approvals or gates is checked in the walk.** RUNS-01 and RUNS-02 passed it for that reason.

**Suggested fix.** Generate commands from the current state (current hash, pending gates, current `approvalId`), with all result kinds and all actor roles. Check invariants that are independent of the table: `approved` implies quorum on the current hash and cleared mandatory gates; no approval survives an artifact change except a clean same-patch rebase; a `hard_mandatory` gate is never `waived`; each accepted command matches an authorization table written separately from `machine.ts`; after `effect_completed` only `succeeded`, `rolled_back` and `failed` are reachable.

### TEST-02: the core property test is 24 fixed cases, and several error paths are never asserted

**Where:** `packages/core/test/engine.test.ts:56-67`, `packages/core/test/crash.test.ts:39-41`, `packages/core/test/crash-worker.ts:22`.

- `seed: 20261124` with `numRuns: 24` means the same 24 inputs on every run. It is a fixed example suite, not a search. The streams have at most 14 commands, on one stream, with one engine, no leases and no peer events mixed in.
- `clock-regression` and `invalid-event` are never asserted anywhere. Nor is HLC exhaustion or the schema-version guard. I checked all of them by hand (see below) and they behave correctly.
- The crash test parks the child between transactions and kills it there. It never kills inside a commit, so atomicity rests on the database, which is reasonable but worth saying. The recovering process always runs with the clock at 1000, so recovery inside the visibility window is not covered.
- Leases are tested with one scripted sequence. No property covers interleaved claim, renew, expiry and clock steps, which is where CORE-02 sits.

**Suggested fix.** Drop the fixed seed (fast-check prints the seed on failure). Add a model-based lease property with an adversarial clock, and assertions for each `ingest` error.

## Smaller observations

No tests for these. Each is one line of behaviour the lead may want to decide on.

- **Human commands are dropped while `paused`.** `approve`, `respond` and `reject` are not legal in `paused` (`transitions.ts:46-47`, `:71`). §5.3 releases the sandbox before every approval, so `paused` is the usual place for a run to wait. The coordinator must `resume` first, and a decision that arrives before that becomes an empty receipt.
- **An advisory gate that never reports leaves the run in `verifying` for good.** `finish_verification` returns null while it is pending (`machine.ts:159`), and `verifying` has no deadline. The coordinator has to report a timeout for every gate.
- **Fanout has no way to fail one branch.** `select` needs every branch to have an artifact (`machine.ts:284-289`). One lost branch means the run can only be canceled or failed.
- **`lastFailure` survives `iterate`** (`machine.ts:290-293`). A fingerprint seen before a passing round counts as "twice in a row" on its next appearance.
- **An inconclusive `hard_mandatory` gate can be passed by any one eligible approver**, with a reason that may be a single space (`machine.ts:218-235`). A soft gate's waiver needs an override actor and a non-blank reason. §2.2 sends `inconclusive` to a person, so this follows the plan, but the bar is lower than for the weaker gate.
- **A resubmitted plan keeps the previous approval deadline** (`machine.ts:360-361`), so the approver of the new version may have almost no time.
- **The store does not set the isolation level.** Under `default_transaction_isolation = repeatable read` writes fail with unique-key errors: 18 of 20 concurrent commands were rejected in my probe, with no corruption and replay still matching. It fails closed, but setting READ COMMITTED per transaction would remove the dependency on server configuration.
- **The advisory lock key is a constant** (`migrate.ts:20`), so every factory in one Postgres database serializes against every other.
- **`handle` throws for a malformed actor or an empty stream only when the decision emits a fact.** A rejected command with the same malformed input gets a successful empty receipt.

## What I checked and found correct

**Engine and store**

- **One transaction.** Events, projections, receipts, outbox rows and timers commit or roll back together. I read every path and ran the existing rollback test.
- **Receipts.** A repeated command returns the original IDs. The same key with different content returns `key-conflict`. Both hold across two Postgres connections.
- **Effects.** Delivery is at least once and can overlap. Recording is exactly once per key: `finish` with `done = 0` and the result event share a transaction. "Exactly once" for the outside world holds only if the receiver deduplicates on the key, as the README says. That statement is accurate.
- **Postgres concurrency.** Three pools, two node IDs, 150 concurrent commands with duplicate keys, then concurrent dispatch and timer loops. Result: sequence numbers gapless per node, HLC strictly increasing in append order, 100 effects delivered and recorded once each, 100 timers fired once each, replay matches.
- **SQLite ownership.** A second process cannot open a file the first holds (`database is locked`), and can after close. The existing test covers one process only; I checked two.
- **Crash recovery.** The four tested kill points pass on both backends. The only multi-transaction sequence is dispatch (claim, deliver, record), and each gap between its steps is one of the tested points.
- **Timers.** One event per key, including under concurrent polls on Postgres.
- **Leases against stale holders.** An expired holder, the same holder after reacquiring, and any holder after `promote()` are all refused, in the same transaction as the decision. A backward clock step does not revive an expiry the store has observed.
- **HLC.** Strictly increasing across skew, ties and node changes; the logical counter rolls into the wall component; a local event after a peer event at time 500 gets `…500-…001`.
- **Ingest.** Duplicates are no-ops. I confirmed rejection of: a sequence gap, conflicting content under one ID, a per-origin clock regression or equal clock, an event claiming the local node, an HLC whose node differs from the event's, an ID that does not match node and sequence, an unknown envelope field, a payload the domain rejects, and `NaN`.
- **Migration.** Opening is idempotent, and a store with an unknown schema version is refused.
- **Replay.** `matches` holds after every scenario above, and turns false when a projection row is tampered with.

**Run state machine.** I wrote a model explorer (not committed) that walks random configurations (1 to 3 gates of every enforcement level and tier, 1 or 2 approvals, auto-approval, retry and iteration limits) with commands built from the current state and eight actors. The final version ran 80,000 walks of up to 120 steps and reached all 97 edges. It found no violation of these:

- `approved` and `applying` require a quorum of eligible approvers on the current hash, or auto-approval with no unpassed advisory gate, and every mandatory gate passed or waived on evidence for the current artifact.
- An approval survives an artifact change only through a clean rebase with an unchanged, non-null patch ID. It is dropped if the approver is the new last pusher.
- Only an effector presenting the current `approvalId` moves `approved` to `applying`. Old IDs are refused after any resubmission or rebase.
- No `hard_mandatory`, `advisory` or `shadow` gate is ever `waived`.
- Every accepted command matches an authorization table I wrote independently. No agent actor is ever accepted.
- `cancel` is never accepted in `applying` or `rolling_back`. A run that reached a terminal state accepts none of eight probe commands, before or after its old deadline.
- The log replays to the same snapshot after a JSON round trip.

The explorer's only findings were RUNS-01, RUNS-04 and the inconclusive-gate observation. `engine-smoke.ts` passes on Node and Bun, and the README diagram matches the table.

**Gaps the READMEs already state, which I confirmed and did not re-report**

- A rejected command gets a successful empty receipt, so the caller cannot tell rejection from a no-op.
- `history()` and `replay()` load the whole log.
- There is no tenant field; `ingest` rejects an envelope that carries one.
- There is no poison-effect policy, backoff or attempt count.
- `promote()` invalidates worker leases but does not fence a second coordinator on the same store.
- An `id-conflict` on ingest stops that peer's stream instead of recording a conflict event (§5.9).

## What I could not check

- Durability under power loss, and a kill inside a commit. The tests and my probes kill only between transactions.
- Postgres failover or a connection dropped mid-commit.
- SQLite file locking on Linux, Windows or a network filesystem. Everything ran on macOS.
- Coordinator promotion across machines. There is no transport yet.
- Long runs. Nothing here ran for more than a few minutes, and the largest store held about 6,000 runs.
- The real event catalog. P0-12 uses its provisional one.

## Responses

P0-18 accepted all 15 findings. The tagged regression proofs now run by default.

| Finding | Resolution |
| --- | --- |
| CORE-01 | The trusted API and scheduler can decide commands during or after a worker lease. The worker entry point requires a domain-allowed command and checks the fence before consulting the receipt. |
| CORE-02 | Each epoch records its grant or renewal time. Observing expiry, or a clock correction behind that grant, retires the epoch durably. Reacquisition uses the current wall clock. |
| CORE-03 | Enqueue validates timer facts. A validator change can quarantine an already queued row when it comes due. Other timers continue. |
| CORE-04 | Ingest enforces configurable future skew and reserves the ceiling of the HLC range. |
| CORE-05 | JSON round-trip checks accept negative zero and canonicalize it before reduction. A receiver result that still cannot be represented gets a durable failure fact and finishes the row. |
| CORE-06 | Durable enqueue ordinals order eligible effects. Claims move retries behind the existing queue and ahead of later arrivals. Version 1 rows recover originating event order. Old intents from the same event retain key order because v1 did not record their relative positions. |
| CORE-07 | Per-stream projections reduce one row. The proof now uses a scalar count per stream. A second test measures projection reads and writes through the real run adapter. Replay uses keyset pages within the transaction. |
| CORE-08 | Ingest binds the envelope node to the authenticated sender. Replicas accept user-attributed facts only from the configured coordinator. Worker-originated facts require domain opt-in. The run proof now exercises actual ingest on both stores. |
| RUNS-01 | Live verification, including waits originating there, refuses cancel and reject. Expiry of a live wait enters rollback. |
| RUNS-02 | A gate-failure block refuses fresh submissions until human intervention. |
| RUNS-03 | The engine passes trusted decision time separately. The proofs pass a forged legacy body timestamp and an independent coordinator time. |
| RUNS-04 | A waiver also excludes the starter and last pusher. |
| RUNS-05 | Pending and retrying shadow gates do not hold up later tiers. |
| TEST-01 | The generator explores reachable snapshots with valid evidence and actor capabilities. It asserts every command/source/destination edge, quorum and gate clearance at approval, and the allowed post-effect terminal outcomes. |
| TEST-02 | Fast-check selects a fresh seed and reports it on failure. The suite runs 64 command histories, models lease operations across clock jumps, checks invalid and regressing peer events, and kills a process after the transaction callback's writes and before database commit. |
