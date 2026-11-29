# P3-R2: Cross-vendor code review of Phase 3 Wave 2 (`main..6a83b5e`)

- **Reviewer:** Claude Fable 5.2 (`claudeAgent`, `effort: high`)
- **Reviewed range:** `main..6a83b5e` (`P3-20` through `P3-27`)
- **Initial verdict:** **Hold** (3 Highs in `P3-20`; `P3-21`–`P3-25` security boundaries held)
- **Disposition:** All 3 Highs (`H1`–`H3`), 5 Mediums (`M2`–`M6`, `M7`), and 3 Lows (`L1`, `L2`, `L4`) fixed by OpenAI (`P3-F4` on `gpt-6.2-astra`, `P3-F5` on `gpt-6.2-sol`) and verified on Node 24 & Bun 1.4.5. Remaining non-blocking items (`M1`, `L3`, `L5`) are documented transparently below.

## Findings & Resolution

| ID | Severity | Area | Finding | Resolution |
| --- | --- | --- | --- | --- |
| H1 | High | P3-20 | Planned handoff drain called `scheduler.workers.release()` after entering `handing_off`, where writer gate refused it. | **Fixed (`P3-F4`, `910e6c6`):** Added internal `handing_off` drain close path (`close.ts` / `engine.ts`), verified revocation of git/model/data-plane/broker access, added L4 deadline-lapse fallback, and added active-lease handoff regression test (`handoff-active-lease.test.ts`). |
| H2 | High | P3-20 | Recovery could not be completed through CLI (`resume` passed `[]`; no CLI verbs for `pendingReview`, `reconcileEffect`, or `repairMissing`). | **Fixed (`P3-F4`, `910e6c6`):** Added `factory coordinator pending`, `reconcile <key> --decision delivered\|retry\|hold [--result <json>]`, and `repair-blobs`; wired `resume` to consume durable/inline reviews; tested end-to-end through `runAsync` (`coordinator-recovery-cli.test.ts`). |
| H3 | High | P3-20 | Quarantined tombstones only read from local store's own archive, missing tombstones quarantined on other replicas. | **Fixed (`P3-F4`, `910e6c6`):** Added checksummed replica orphan export (`--export`) and coordinator import (`--import`) feeding `reconcileTombstones`, and required import or `--confirm-orphans-checked` before `resume`. |
| M1 | Medium | P3-21 | Production worker `ReviewRuntime`/`ControlRuntime` providers remain dormant unless a qualified sandbox provider is configured. | **Documented transparently:** Core/decider/dispatch/routes/UI/tests ship complete and fail closed (`unsupported`) until a qualified provider with lifecycle hooks is configured. |
| M2 | Medium | P3-23 | Live session stream (`sessionRestricted`) did not follow restricted transcript classification. | **Fixed (`P3-F5`, `7b35e61`):** Team live agent sessions now require `read_restricted` (`up-agent-session-access.test.ts`). |
| M3 | Medium | P3-23 | `filteredBootstrapDomain(() => false)` hardcoded never-lossy and never rotated filtered stream ID after lossy recovery. | **Fixed (`P3-F5`, `7b35e61`):** Lossy recovery journals a replacing `begin` with a fresh filtered stream ID (`filtered-incremental.test.ts`). |
| M4 | Medium | P3-23 | Full-history folds on hot paths (`referenceLedger(tx)` and `up-filtered.ts` `ensure()`). | **Fixed (`P3-F5`, `7b35e61`):** Checkpointed incremental blob-reference ledger (`retention-checkpoint.test.ts`) and warm incremental filtered commit folding (`filtered-incremental.test.ts`). |
| M5 | Medium | P3-20 | Quarantined v2 tombstone whose `refEvent` was itself orphaned threw and blocked `resume` forever. | **Fixed (`P3-F4`, `910e6c6`):** Absent orphaned `refEvent` recorded as `not_applicable` (`promotion-tombstones.test.ts`). |
| M6 | Medium | P3-20 | Retired coordinator failed to restart once shared inventory listed its successor. | **Fixed (`P3-F4`, `910e6c6`):** Retired role matches `storedEpoch`'s inventory entry and continues read-only sync service after restart. |
| M7 | Medium | P3-26b | MCP private-CA trust anchor (`launch.caBundles`) not mounted by Docker runner. | **Fixed (`P3-F5`, `7b35e61`):** Validated, staged, read-only mounted, and cleaned up in `up-mcp-docker.ts` (`up-mcp-ca-mount.test.ts`). |
| L1 | Low | P3-23 | Restricted-hash 403/404 existence oracle in `packages/server/src/app.ts:818`. | **Fixed (`P3-F5`, `7b35e61`):** Unauthorized restricted hashes return identical `404 not_found` (`restricted-404.test.ts`). |
| L2 | Low | P3-20 | `filtered-store.ts` relied only on `sf_version = -1`, leaving `store-kind` marker unwritten. | **Fixed (`P3-F4`, `910e6c6`):** Filtered SQLite stores persist `authority/store-kind = filtered/v1` alongside `sf_version = -1`. |
| L3 | Low | P3-20 | Offline-only authority CLI commands (`backup`, `orphans`, `resume`, `handoff cancel`) require stopping the installation. | **Documented** in integration notes and Wave 3 runbooks (`P3-37`). |
| L4 | Low | P3-25 | Plain `http://` remote pack URLs accepted in `packages/config/src/pack.ts`. | **Fixed (`P3-F5`, `7b35e61`):** Remote packs require `https://` (`http://` allowed only for loopback hosts, `pack-url-policy.test.ts`). |
| L5 | Low | P3-20 | One-shot read commands default to `factory.sqlite` unless pointed at a promoted `replica.sqlite`. | **Carried to Wave 3** (`P3-35` / CLI store-path helper). |
