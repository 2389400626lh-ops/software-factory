# Hosted beta incident response

The SRE on-call opens the incident and assigns an IC, technical owner and communications owner. Record detection time, affected regions and scoped customer impact, containment and recovery times, decisions, and restricted evidence links in the operator journal. Sign incident updates with the designated incident key. Retain audit evidence and follow the incident-specific notification path below. The communications owner publishes regional state through the [independent status page](hosted-slos-and-status.md) and sends scoped customer updates over approved contacts. For urgent customer impact, send an initial update within 30 minutes of confirmation and provide a next-update time. Security and Privacy determine any required disclosure deadlines.

## RLS disclosure

- **Page Security and database on-call** on any suspected cross-tenant or sibling-team read, write or export, including a failed isolation canary.
- **Contain.** Disable the affected routes and job consumers, fence implicated sessions and DB roles, and preserve request IDs, audit anchors, database logs, deployed policy revisions and access windows. Keep customer data in restricted evidence storage.
- **Recover and verify.** Identify affected scopes from trustworthy logs. Correct policies, role grants and transaction scoping in staging. Test valid requests and cross-scope denials with two tenants and sibling teams across HTTP, jobs, views and exports. Verify journal integrity against the independent anchor, then reopen by region.
- **Notify and rehearse.** Security and Privacy approve scoped notices with exposure window, data classes, containment and customer actions. Simulate a synthetic canary failure and time route isolation, impact determination and verified reopening.

## Key loss or rotation failure

- **Page Key Custody and Security** for any suspected key compromise, missing active key version or three consecutive unexpected wrap/unwrap failures within five minutes.
- **Contain.** Freeze impacted signing, decrypt or relay delivery paths. Preserve authoritative revision pointers, KMS audit events, wrapper versions and backup inventory. Revoke compromised access, and hold versions needed to recover protected records.
- **Recover and verify.** Restore authorized access to a trusted version or rotate using the approved tenant/purpose mapping. Verify rewrap and compare-and-swap the wrapper against the active revision. Check current records and retained backups, cross-scope and stale-revision denials, and signature verification. Keep affected work on hold if required key material cannot be recovered.
- **Notify and rehearse.** Tell affected customers which workflows are held, whether they must rotate credentials, and when access is verified. Interrupt a rotation with a concurrent secret update and prove both latest-revision safety and backup readability.

## Provider outage

- **Page Provider Integrations and SRE** on the [probe or burn alerts](hosted-slos-and-status.md), or on three consecutive service failures from a regional dependency in five minutes.
- **Contain.** Classify the failing provider and affected operation. Pause new placements or requests to that dependency, preserve in-flight operation identifiers, and rate-limit retries. Use alternate placement only within approved region, binding and key policy.
- **Recover and verify.** Restore admission gradually after probes pass. Check durable lease state, effect receipts and provider account attribution before replaying ambiguous operations. Verify error rates, backlog drain and recovery of the relevant SLO.
- **Notify and rehearse.** Announce affected components and regions, estimated next update, and restoration after the canaries pass. Inject a dependency timeout and rehearse admission pause and safe replay.

## Relay backlog

- **Page Relay on-call** when the oldest accepted delivery to a healthy coordinator exceeds 60 s for five minutes, or when monotonic delivery sequence checks fail.
- **Contain.** Inspect authorized queue depth, oldest age and per-endpoint acknowledgements. Fence a broken recipient or pause admissions before capacity is exhausted. Keep accepted payloads encrypted and preserve durable cursors and acknowledgements.
- **Recover and verify.** Repair the dependency or recipient, then resume from the last durable acknowledgement using the same delivery IDs. Check signature, recipient binding, sequence and payload integrity, then verify duplicate suppression and drain age. Account for customer-offline queues separately.
- **Notify and rehearse.** Tell affected customers whether delivery is delayed and when the queue is caught up. Stall a healthy synthetic endpoint, resume with a lost acknowledgement, and verify ordered, deduplicated recovery.

## Billing divergence

- **Page Billing on-call** on any unexplained amount or usage difference in daily close, an ambiguous receipt, or a billed BYO/customer-storage invariant violation.
- **Contain.** Hold affected invoice issue and outbox keys. Preserve immutable facts, price-table versions, upstream statements, object inventory, scoped receipt keys and independent settlement evidence. Keep historical imports outside export.
- **Recover and verify.** Look up each ambiguous key in durable sink history. Reuse a confirmed receipt and submit with the existing key only on authoritative absence. Hold unresolved keys. Attribute credits by provider account, product and billing period, append approved deltas, and rerun reconciliation. Require exact zero unexplained USD, matching provider usage and storage byte-time, and a receipt for every acknowledged row.
- **Notify and rehearse.** Explain invoice delay or correction to affected billing contacts with the impacted period and resolution. Crash a synthetic outbox after submission across two tenants and sibling teams, then verify lookup, holds, adjustment allocation and invoice parity.

## Fenced restore

- **Page Coordinator and Storage on-call** for any conflicting epoch, unverified authoritative head, failed restore verification, or missing required standby object. Keep measurements and decisions in the restricted operator record.
- **Contain.** Fence the old authority at the data plane, git sidecar, broker and gateway. Stop dispatch and effect execution. Record the authoritative inventory, latest issued epoch, accepted head and outstanding or quarantined effects. Confirm fences independently before starting a replacement.
- **Recover.** Verify the backup and live object set in isolated staging, including digest, schema, lineage and latest issued epoch. Use a fresh installation identity and a proven unused next epoch. Reconcile pending effects, import peer orphan quarantines as needed, repair referenced blobs, and apply retention and tombstone holds before reads. Maintain recovery holds when lineage, effects or missing blobs remain uncertain. [ADR-0021](../decisions/0021-coordinator-promotion-recovery-backup.md)
- **Offline authority CLI.** Stop the relevant factory installation and verify its authority listeners and workers have stopped before `factory backup <dir>`, `factory backup restore <dir> --into <empty-target> --confirm <checks>`, `factory coordinator orphans [--export <path> | --import <path>]`, `factory coordinator resume [--confirm-orphans-checked]`, or `factory coordinator handoff cancel <operation>`. Check or import peer quarantines before confirming the flag. Cancel a handoff only before retirement and after outstanding work is quiesced. Restore confirmation follows the fencing and inventory checks. [P3-R2 L3](../reviews/p3-r2-wave-2.md)
- **Verify, notify and rehearse.** Verify commit-chain and accepted-head parity, referenced object hashes, retention holds, orphan state, and rejection of old credentials and leases. Bring up the new authority and reopen traffic after a synthetic durable lease and effect reconciliation succeed. Tell impacted customers the write freeze interval, recovery point and any manual review they need. Rehearse with a surviving old process, missing object and unresolved effect.

## Rehearsal record

For each scenario record the exercise date and owners, injection time, first alert and acknowledgement, containment time, verified recovery time, affected synthetic scopes, integrity evidence, and notification timestamps. Capture elapsed detection and recovery times from the injection. File corrective actions with owners and due dates. Keep all six exercise records with the pilot release evidence.
