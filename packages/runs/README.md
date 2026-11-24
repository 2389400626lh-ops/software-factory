# Run state machine

`decide(request, run, actor, now)` emits zero or one fact. Attach the authenticated envelope actor and fold facts with `reduce`, starting from `null`. A run enters the queue with a resolved policy and ordered gate definitions. The ledger retains every accepted submission, finding, decision and waiver. The projection retains the current version.

Each command carries its observed revision. The engine supplies trusted coordinator time in milliseconds separately, and the decision records it for replay. A stale command emits no fact. Parallel reporters must reconcile with the latest snapshot and resubmit only evidence for the same artifact and attempt. Gate results also name the artifact hash. The same guards apply to replay. Only trusted coordinator components report operational outcomes, freshness checks and clean rebases. Only an effector presenting the current run-scoped approval ID and hash can start applying.

Submit ends the agent stage. A plan submission requests spec approval. An implementation submission starts a gate pass. Gates with the same numeric tier may report in any order. Later tiers wait for cheaper checks. The coordinator reports a verifier timeout as a failure with a fingerprint. The coordinator calls `finish_verification` after the pass closes. A missing mandatory result then counts as a failure. A first gate error leaves that gate retrying. A second mandatory error blocks the run for the workflow maintainer. Manual guidance and takeover reopen implementation without replenishing the automatic fix budget. A waiver requires an explicit override actor and a written reason. The override actor must also be independent of the requester, starter, agent and last pusher. After effect completion, cancel and reject are refused. A live mandatory failure or an expired live wait enters rollback, including when the wait was paused or blocked.

## Verification

Run `bun run check` on Node 24 and `bun packages/runs/scripts/diagram.ts --check`. With a P0-02 checkout available, run `node packages/runs/scripts/engine-smoke.ts <checkout>` and `bun packages/runs/scripts/engine-smoke.ts <checkout>` to drive a full run through the engine using in-memory SQLite and compare the replayed projection.

## Transitions

The diagram lists candidate status edges. Actor, stage, revision, deadline and evidence guards further restrict each command. Regenerate it with `bun packages/runs/scripts/diagram.ts`. The test suite checks the committed copy.

<!-- diagram:start -->
```mermaid
stateDiagram-v2
    [*] --> queued: create
    queued --> provisioning: start
    provisioning --> running: provisioned
    running --> running: stage_completed, fanout, branch_completed
    running --> verifying: submit, select
    running --> awaiting_approval: submit
    verifying --> verifying: submit, rebase, gate_result
    approved --> verifying: submit, rebase
    awaiting_approval --> verifying: submit, rebase
    awaiting_approval --> awaiting_approval: submit, approve
    blocked --> verifying: submit, waive, retry
    awaiting_input --> verifying: submit, resolve_gate
    paused --> verifying: submit
    paused --> awaiting_approval: submit, resume
    verifying --> awaiting_input: gate_result
    verifying --> running: gate_result, finish_verification, iterate
    verifying --> blocked: gate_result, finish_verification, block
    verifying_live --> verifying_live: gate_result
    verifying_live --> awaiting_input: gate_result
    verifying_live --> blocked: gate_result
    verifying_live --> rolling_back: gate_result, finish_verification
    verifying --> approved: finish_verification
    verifying --> awaiting_approval: finish_verification
    verifying_live --> succeeded: finish_verification
    awaiting_approval --> approved: approve
    awaiting_approval --> running: approve, request_changes
    awaiting_approval --> rejected: reject
    blocked --> rejected: reject
    awaiting_input --> rejected: reject
    blocked --> verifying_live: waive, retry
    awaiting_input --> verifying_live: resolve_gate
    awaiting_input --> running: resolve_gate, respond
    awaiting_input --> blocked: resolve_gate
    awaiting_input --> rolling_back: resolve_gate, timer_fired
    approved --> applying: apply
    applying --> verifying_live: effect_completed
    rolling_back --> rolled_back: rollback_completed
    blocked --> queued: retry
    blocked --> provisioning: retry
    blocked --> running: retry, guide, take_over
    stalled --> provisioning: retry
    stalled --> running: retry
    stalled --> verifying: retry
    queued --> canceled: cancel
    provisioning --> canceled: cancel
    running --> canceled: cancel
    verifying --> canceled: cancel
    awaiting_approval --> canceled: cancel
    approved --> canceled: cancel
    awaiting_input --> canceled: cancel
    paused --> canceled: cancel
    stalled --> canceled: cancel
    blocked --> canceled: cancel
    running --> stalled: lease_expired
    provisioning --> stalled: lease_expired
    verifying --> stalled: lease_expired
    queued --> expired: timer_fired
    awaiting_approval --> expired: timer_fired
    stalled --> expired: timer_fired
    awaiting_input --> expired: timer_fired
    paused --> expired: timer_fired
    paused --> rolling_back: timer_fired
    blocked --> expired: timer_fired
    blocked --> rolling_back: timer_fired
    awaiting_approval --> paused: pause
    awaiting_input --> paused: pause
    paused --> awaiting_input: resume
    running --> awaiting_input: ask
    queued --> blocked: block
    provisioning --> blocked: block
    running --> blocked: block
    running --> no_op: no_op
    provisioning --> failed: fail
    running --> failed: fail
    applying --> failed: fail
    rolling_back --> failed: fail
    succeeded --> [*]
    no_op --> [*]
    rejected --> [*]
    failed --> [*]
    expired --> [*]
    canceled --> [*]
    rolled_back --> [*]
```
<!-- diagram:end -->

## Open questions

- P0-01 has yet to publish the run event catalog. New decisions emit v2 facts. Replay retains the v1 decision rules for existing history. The local facts use dotted names, the observed revision, coordinator time and the accepted command data. Replace those codecs and confirm event granularity with the catalog owner.
- The adapter persists one row per run. Read it with `engine.projections(stream)`. Workers report provisioning, stage completion, submissions, questions, branch completion and no-op outcomes through the fenced worker entry point. All other commands originate with the coordinator API or its scheduler. Rejected commands return an empty fact list. The engine can therefore record an empty successful receipt. A caller needing an explanation will need a richer decision result. The engine owns serialization, timers, effects and stale worker fencing.
- The snapshot holds resolved actor IDs and one approval count. Resolver lookups, group and sequential approvals, audit sampling and authorization of system components belong to integration. Bind authenticated commands to the run stream. Policy excludes starter, agent and last pusher even when requester exclusion is disabled.
- All human waits use the configured maximum age and expire when a coordinator timer reports the deadline. Pause preserves the deadline. A scheduler should target the current wait and revision. Reminder, escalation and custom expiry outcomes require policy and timer contracts.
- Owner roles for connection, budget, capacity, dependency, policy and reservation blocks are provisional. A trusted retry signals the underlying condition has cleared. An operator may explicitly restart a failed infrastructure check. Gate failures require guidance, takeover, waiver or rejection.
- Fanout waits for all declared branches and verifies the selected artifact. Selection policy and loop continuation are resolved upstream. The projection enforces the iteration cap. Partition integration and the revert workflow itself need workflow orchestration.
