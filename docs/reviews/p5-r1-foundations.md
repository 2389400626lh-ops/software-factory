# P5-R1 Foundations Review — Phase 5 Wave 1 (`bdbd8b8b`)

- **Reviewer:** `claude-sonnet-5-5` (cross-vendor review)
- **Reviewed Commit:** `bdbd8b8b06adf902ba3ad8dd7205902824b53c41` (`phases-4-5/wave-1`)
- **Verdict:** **REVISE**

Targeted verification passed on both Node 24.22.3 (216 pass, 7 skip) and Bun 1.4.5 (197 + 19 pass, 7 skip), but 1 Blocker and 5 Highs require remediation before Wave 1 sign-off.

## Blocker
- **B1:** `packages/workflow/src/decide/effects.ts` (`unsettled`) only blocks on `OUTCOME_UNKNOWN` for `lookup` effects; `idempotent` merges (Azure DevOps, Forgejo) terminate as `failed` instead of blocking with `blocked.effect` for reconciliation. Azure async pending completion must report retryable pending/unknown state.

## High
- **H1:** Azure DevOps merge effector lacks a durable `mergeJournal` like Forgejo; retry after lost reply with unchanged revisions sends a second write.
- **H2:** Hosted `coordinator.ts` apply rewrite can strand runs in `applying` when `reconcile` is absent or misrecord `failed` if `settleApplied` throws after a landed apply.
- **H3:** Track composition-root wiring boundaries explicitly; move test-only Wave 1 dependencies out of hosted runtime `dependencies`.
- **H4:** Enforce `PlacementChecker` on real hosted sinks (`database`, `blob_store`, `kms`, `push_delivery`) and `CellRelay.forward` (`model_proxy_upstream`, `mcp_upstream`), and add missing ADR-0027 residency sink kinds (`temporal_history`, `backup_store`, `log_sink`, `dead_letter`, `snapshot_store`).
- **H5:** Provide async durable `ScimStore` + catalog-backed hosted store with outbox drain and validated non-owner SCIM group-to-role bindings.

## Medium & Low
- **M1:** Tighten K8s `ValidatingAdmissionPolicy` CEL (`ports`/`hostPort`, `procMount`, pod `securityContext`, `nodeName`, limits, `activeDeadlineSeconds`) and evaluate CEL in tests.
- **M2:** Move `InMemoryKubernetesApi` simulator out of production `packages/sandbox-kubernetes/src/index.ts` export.
- **M3:** Strict key allowlist in `validateNoticeStream` rejecting `republish`/`subject_transform` and validate returned server stream config.
- **M4:** Exclude tombstoned/deleted SCIM entries from `externalId` 409 conflict checks.
- **M5:** Do not drop custom injected notifiers in `apps/hosted/src/push.ts`.
- **L1–L7:** Recheck every counted approver in `approvalEligible`; emit `approval.invalidated` + push on `requestFresh`; evict revoked runner leases and ignore in `queueLocal`; SCIM string `active`/enterprise schema/`remove` members value array/body limit; fail import-graph test on non-literal dynamic imports; generic login error for deactivated users.

---

## P5-R1r Recheck (`fb2f46b5`)

- **Reviewer:** `claude-sonnet-5-5`
- **Verdict:** **GO**
- Verified B1, H1–H5, M1–M5, and L1–L7 resolved cleanly (`e3eb503b`, `76f405c2`, `f9d40276`, `9e2c4e84`, `cdfc8561`, `556a42b3` merged at `fb2f46b5`), with 251/251 targeted recheck tests (7 skips for unsupported sandbox capabilities) passing on Bun 1.4.5 and 330/330 Phase 5 Wave 1 tests passing on both Node 24 & Bun.
- Enterprise adapters remain opt-in/disabled by default until real-infrastructure qualification and Wave 2/3 composition-root integration.
