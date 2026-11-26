# P2-R1a: review of the Claude-written Phase 2 Wave 1 tasks

- **Reviewer:** GPT-6.2 Astra, 2026-11-26.
- **Reviewed:** `phase-2/wave-1` at `c329001`, against `main`.
- **Verdict:** hold. Fix the high findings, then recheck them through the production transport, the concurrent claim path and the current action endpoint.

## High
1. **A report can be recorded under another worker's lease.**
   - **Where:** `packages/workflow/src/dispatch-records.ts:95`, `dispatch.ts:859`.
   - **Problem:** the fence index leaves out the holder. `report` checks the caller against the submitted fence, but `record` renews and commits using the fence from the retrieved record. A failed renewal can also close the retrieved worker's grants. So one worker's report can settle another worker's attempt, or revoke its access.
   - **Fix:** require the authenticated worker *and every fence field* to match the stored assignment before renewing, reporting or cleaning up.
   - **Test:** a mismatched caller leaves the other lease, its receipt and its grants untouched.
2. **Worker RPCs use the wrong path in production.**
   - **Where:** `packages/sync/src/worker-client.ts:71`, `packages/sync/test/worker-fakes.ts:33`.
   - **Problem:** the client strips `/sync/v1`. Both production transports send the path as given; only the test transport adds the prefix back. With `workerClient` + `unixTransport` + `unixListener` + `syncServer`, hello returned `not_found`. Lease blob requests use the same path builder.
   - **Fix:** send the complete `WORKER_ROUTES` paths, and make the fake behave like the transports.
   - **Test:** hello, claim, upload and report over a real Unix socket.
3. **A lookup effect can be duplicated inside the promised two-minute window.**
   - **Where:** `packages/workflow/src/decide.ts:2292`, `domain.ts:139`, and core's hold.
   - **Problem:** an ambiguous transport failure schedules a *new* queue row. Core measures the hold per row key, so the new row has no previous attempt. Observed lookups ran at 0, 30 and 90 s. A comment POST that times out and becomes visible at 45 s can be posted twice by the lookup at 30 s. Migrated Phase 1 rows carry neither the hold nor any previous-attempt metadata.
   - **Fix:** track ambiguity by the effect's stable idempotency key across queue rows. On upgrade, hold legacy lookup rows that may already have been delivered.
   - **Test:** a provider that returns a transport error before its write becomes visible.
4. **A person retrying an unknown outcome can create a new effect.**
   - **Where:** `packages/server/src/requests.ts:65`, `packages/workflow/src/decide.ts:2615`.
   - **Problem:** the HTTP parser rejects `retry.effect` (`unexpected field: effect`). A plain `retry` falls through to entering the stage again with a higher attempt number, which changes the provider marker (`open_pr:1` becomes `open_pr:2`). A comment already committed under the first marker would then be missed. This affects today's `factory up`.
   - **Fix:**
     - accept `effect` at the HTTP boundary;
     - for a run blocked on `outcome_unknown`, resolve a plain `retry` to the stored effect, or refuse it.
   - **Test:** both forms through the action endpoint.
5. **Claim replay and pool admission race.**
   - **Where:** `packages/workflow/src/dispatch.ts:1023` and `:506`.
   - **Problem:**
     - The in-flight claim promise is installed *after* an awaited durable lookup. Observed: two distinct assignments from concurrent calls by one worker with one `claimId`.
     - The pool count is read before the slot is reserved. Observed: two workers each got an assignment from a pool capped at one.
   - **Fix:** install the per-worker, per-claim promise before the first await. Reserve the pool slot atomically with the grant, and release it on failure.
   - **Test:** keep both concurrency cases as tests.
6. **Incomplete push evidence can authorise a head.**
   - **Where:** `packages/workflow/src/dispatch.ts:400` and `:805`; `go/factory-net/internal/gitproxy/session.go:303`.
   - **Problem:**
     - With no session snapshot, `checkChange` takes the expected head from the report, so an untrusted worker that was granted no git session can submit an unverified head.
     - With a snapshot, `lastPush` ignores the proxy's sign that later records were omitted (`record_limit`), so an older head can look like the last accepted push.
     - Freeze is optional on this path.
   - **Fix:**
     - require complete, frozen coordinator evidence for remote git outputs;
     - refuse incomplete snapshots, or have the proxy keep an authoritative last accepted push per ref;
     - use `AcceptedHead` only when the snapshot shows this session made no accepted push.
7. **Grant cleanup can finish while access is still live.**
   - **Where:** `packages/workflow/src/dispatch.ts:383` and `:1238`.
   - **Problem:**
     - `revoke` ignores fulfilled `{ok:false}` results, and `close` removes the record from the open index, so a data-plane DELETE that fails during release is forgotten.
     - The sweep skips a still-live fence without checking whether the run was cancelled, so a cancelled worker that stops heartbeating keeps access until expiry.
     - During close, a slow freeze can pass the expiry before the earlier "live" decision is used to persist a head.
   - **Fix:**
     - sweep open grants against both the fence and the current assignment;
     - keep failed revocations durably and retry them, including partially installed grants;
     - revalidate the fence when committing a head from close.
8. **Authorisation can outlive a grant or a directory role.**
   - **Where:** `packages/workflow/src/dispatch.ts:469`, `packages/sync/src/tailnet.ts:211`.
   - **Problem:**
     - Pool eligibility uses the pools cached at hello, so a worker keeps claiming from a pool that was removed.
     - The tailnet authenticator gives a personal node every role in the capability map before checking its owner's directory rights. So a viewer's personal machine with a replica grant can download the full restricted log, against the plan's rule that only maintainers and admins get one.
   - **Fix:**
     - intersect every claim with the *current* grant, including after a long poll;
     - a personal node needs current `read_restricted` authority to replicate;
     - grant-only replica authorisation is for tagged nodes only.
9. **A team-bound store can reopen as a solo writer.**
   - **Where:** `packages/workflow/src/authority.ts:81`.
   - **Problem:** the authority gate treats a stored identity as foreign only when the new engine supplies an identity of its own. So the ordinary solo entry point, started against a copy of a team store, can run commands and dispatch effects while the real coordinator is running.
   - **Fix:** once a store is team-bound, require its bound identity on every writer path. Pass the verified identity to both legitimate local engines. Keep solo behaviour for stores that were never bound.
   - **Test:** add the absent-key case.
10. **A replica rebuild can delete a coordinator store.**
    - **Where:** `packages/sync/src/replica.ts:157`.
    - **Problem:** `rebuild` exports, closes and destroys the database it's given without checking that store's durable role.
    - **Fix:** verify the persisted store role and identity before any destructive rebuild.
    - **Test:** a rebuild against a coordinator store refuses before `destroy` is called.

## Medium
1. **Reports carrying blobs can't finish replay after the lease expires.**
   - **Where:** `packages/workflow/src/worker.ts:214`.
   - **Problem:** after a lost reply, the runner re-uploads every blob under the now-closed lease first. The upload is refused, so it never asks for the durable receipt.
   - **Fix:** persist upload completion, or send the report itself on replay and handle `blob_missing` explicitly.
2. **A duplicate commit skips body verification.**
   - **Where:** `packages/core/src/engine.ts:517`.
   - **Problem:** after a cursor loss, a replay with an altered body and the original chain string gets `inserted:false`. History stays intact, but tamper detection never fires.
   - **Fix:** verify the replayed body against the commit already held.
3. **An ambiguity hold changes only the coordinator's queue.**
   - **Where:** `packages/core/src/engine.ts:711`.
   - **Problem:** deferring a row moves its durable `due` with no journal change, so a replica keeps the old value.
   - **Fix:** journal the deferral, or keep the hold local without changing the replicated row.
4. **The upgrade has a separately committed intermediate state.**
   - **Where:** `packages/store/src/migrate.ts:113`.
   - **Problem:** a crash after the store opens but before core's first transaction leaves schema v3 with a pending migration and no baseline. Phase 1 can no longer open that database.
   - **Fix:** make activation atomic with the baseline, or document and test the intermediate state as an upgrade constraint.
5. **Phase 1 lease mutators skip the authority gate.**
   - **Where:** `packages/core/src/leases.ts:88`.
   - **Problem:** `release` and `promote` can change a shared store through an engine refused writer authority. `promote` also bumps the generation, which Phase 2 promises stays at 1.
   - **Fix:** gate `release`, and restrict the legacy generation bump to its supported mode.
6. **Effectors that need approval can quietly get an idempotent guarantee.**
   - **Where:** `packages/workflow/src/decide.ts:2263`.
   - **Problem:** an undeclared custom effector that needs approval is treated as idempotent.
   - **Fix:** require an explicit declaration for approval-required effectors, and carry the GitHub merge's known declaration through the legacy wiring.
7. **Preparing a solo request blocks the scheduler round.**
   - **Where:** `packages/workflow/src/scheduler.ts:606`.
   - **Problem:** a slow repository lookup or input read holds `local.poll()` inside `tick`, delaying timers, effects and lease sweeps. `main` tracked this work in the attempt's background promise.
   - **Fix:** track local claim preparation as in-flight work.
8. **`factory findings` copies a live SQLite database without a consistent snapshot.**
   - **Where:** `packages/cli/src/findings.ts:78`.
   - **Fix:** read through a SQLite snapshot transaction or online backup.
   - **Test:** an active writer.
9. **Repeated ledger entries inflate findings.**
   - **Where:** `packages/ledger/src/findings.ts:533`.
   - **Problem:** concatenated JSONL exports count one run's failures or costs several times.
   - **Fix:** merge versions by entry ID with the ledger's existing winner rule, before windowing and counting.

## Low
1. **Budget admission refuses an exact decimal fit.**
   - **Where:** `packages/budgets/src/admission.ts:139`.
   - **Problem:** $0.10 spent plus $0.20 expected is refused at a $0.30 limit.
   - **Fix:** compare in an agreed fixed-precision unit, and add that boundary case.
2. **The schema accepts an `outcome_unknown` block without its effect.**
   - **Where:** `schemas/v1beta1/events.schema.json:1476`.
   - **Problem:** `blocked.effect` is optional even for this reason.
   - **Fix:** add a conditional requirement next to the existing reason-specific rules.

## Sound
- The `checks_pending` merge wait from Wave 9 survives.
- New commits verify their chain and seq.
- Replica reads refuse until `start`, are owner-only, and filter per event.
- A direct report replay reads its receipt before checking expiry.
- Lease blob uploads verify hashes and need a live fence the caller owns.
- With complete frozen evidence, the full git tuple is checked.
- No forge token or model key appears in the assignment shape.
- The scoped suites pass: 713 tests on Node and 713 on Bun.

## Fix status

The fixes are merged into `phase-2/wave-1`. Each one has a test that fails without it; the fix tasks confirmed this by restoring the old code. The re-check is P2-R1c.

- **H1, a report under another worker's lease** (P2-F15). Every fence field, holder included, must match, and the record must name the caller. This covers renew, pushes, report, release and blobs. Tests: real interleavings in `packages/sync/test/worker-races.test.ts`.
- **H2, worker RPC paths** (P2-F15). The client sends the full `WORKER_ROUTES` paths, and the loopback fake now behaves like the transports. Test: `worker-unix.test.ts` runs hello, claim, renew, upload and report over a real Unix socket.
- **H3, lookup duplicates** (P2-F16). An outbox intent carries its `effectKey`. A row is held two minutes from any attempt of the same effect, on core's monotonic clock; that covers a retry's new row and Phase 1 rows carried over. The hold is in memory only (M3).
  - **Not closed:** a Phase 1 ambiguous failure whose retry timer fires after the upgrade (ADR-0018).
- **H4, retrying an unknown outcome** (P2-F15). `retry.effect` is accepted at the HTTP boundary. A plain `retry` of an `outcome_unknown` run re-requests the stored effect under its key. Tests: `packages/server/test/retry-effect.test.ts`, through the action endpoint.
- **H5, claim and pool races** (P2-F15). The claim's promise is registered before the first await, and the pool slot is reserved atomically with the grant. Tests: both races.
- **H6, push evidence** (P2-F15). A `git/change` head comes only from frozen, complete coordinator evidence. An unfrozen session, a session missing at the coordinator, or a truncated snapshot (`record_limit`) is refused.
- **H7, grant cleanup** (P2-F15). Failed revocations are kept and retried by the sweep. A grant id is recorded before install. The sweep closes leases whose attempt is no longer current. `close()` re-checks the fence after freezing.
- **H8, authorisation outliving a grant** (P2-F15, P2-F16).
  - **Pools half (P2-F15):** each claim intersects with the grant proved on the current call.
  - **Tailnet half (P2-F16):** a personal node replicates only with its owner's current `read_restricted`.
- **H9, a team store reopened solo** (P2-F16). A bound store refuses an engine with no identity.
- **H10, a replica rebuild deleting a coordinator store** (P2-F16). `rebuild` checks the store's recorded role first.
- **M1** (P2-F15): a replay sends the report first, and uploads only after `blob_missing`.
- **M2** (P2-F16): a duplicate commit is re-chained.
- **M3** (P2-F16): holds are in memory only, through `next(…, except)`. The in-memory store honours `except` (a lead follow-up).
- **M4** (P2-F16): the schema version moves to 3 inside the import transaction.
- **M5** (P2-F16): `release` is gated; `promote` works in solo mode only.
- **M6** (P2-F15): an effector that requires approval must declare `idempotent`. `EFFECTOR_SHAPES` carries each guarantee.
- **M7** (P2-F15): solo request preparation is tracked in-flight work, and a claim still being prepared at shutdown is handed back.
- **M8** (P2-F17): `factory findings` reads a consistent snapshot, re-reading the database and journal until two reads agree. `factory replay` uses the same snapshot (a lead follow-up).
- **M9** (P2-F17): ledger entries are merged by ID with the ledger's winner rule.
- **L1** (P2-F17): budget amounts are compared as whole micro-dollars.
- **L2** (lead): a run blocked as `outcome_unknown` must name its effect in the schema.

**Left for P2-20, the `factory up` assembly:**
- lease renewal past the hard cap;
- a long poll that doesn't see a grant revocation for up to 30 s;
- the 256-record push evidence limit;
- one identity for every local engine.

## Re-checks (P2-R1c to P2-R1g)

GPT-6.2 Astra re-checked the fixes five more times. Each re-check fed a fix round:

| Re-check | Fix round | Tasks |
|---|---|---|
| P2-R1c | 3 | P2-F20, P2-F21, P2-F22 |
| P2-R1d | 4 | P2-F23, P2-F24 |
| P2-R1e | 5 | P2-F25, the handover rebuilt; P2-F26b |
| P2-R1f | 6 | P2-F27 |
| P2-R1g | (final) | none |

**Where it ended.** By P2-R1g:
- every finding on the solo path is closed;
- every R1a finding above is closed, or narrowed to a remote/team-only remainder;
- the remainders are recorded as P2-20 blockers in `docs/phase-2/plan.md`, under "Integration notes".

**Notable decisions:**
- **`factory findings` and `factory replay` refuse a store a running `factory up` holds** (R1a-M8). No outside copy of an exclusively locked SQLite store is guaranteed consistent.
- **The migration's effect keys are read by the delivering domain from the baseline,** whichever engine migrated (R1a-H3).
- **The handover was rebuilt with bounded steps** (ADR-0014).

