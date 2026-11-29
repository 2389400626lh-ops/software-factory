# P3-R1: Cross-vendor review of Phase 3 Wave 1

- **Reviewer:** Claude Fable 5.2 (cross-vendor; all 13 Wave 1 implementation tasks and both fix tasks were written by OpenAI `gpt-6.2-sol` and `gpt-6.2-astra`).
- **Reviewed:** `phase-3/wave-1` at `46560ec` (`main..46560ec`).
- **Initial verdict:** **Hold**, narrowly (0 High, 10 Medium — only `M1` blocking — and 6 Low).
- **Fix round:** `P3-F1` (`gpt-6.2-astra`, `24a868a`, merged `d80c532`) and `P3-F2` (`gpt-6.2-sol`, `e01b291`, merged `8d8bfee`).

## Fix status

| ID | Severity | Finding | Disposition |
| --- | --- | --- | --- |
| **M1** | Medium *(blocker)* | MCP `ask` / `propose_action` wrote repository context notes without requiring `context.record` scope, and descriptions over-promised human inbox items | **Fixed (`P3-F1`, `24a868a`):** `ask` and `propose_action` now refuse with `scope_required: "context.record"` before invoking callbacks; descriptions state accurately that they record run-attributed repository notes; regression tests added. |
| **M2** | Medium | `PlanComment.path` rejected at REST edge (`packages/server/src/requests.ts:46`); `quote` and `path` lengths unbounded | **Fixed (`P3-F1`, `24a868a`):** REST accepts `path` (1–512 chars) and enforces `quote` (1–500 chars); `events.schema.json` enforces `path` bounds; tests added. |
| **M3** | Medium | Off-host MCP route (`allowedOrigins`) and `extraTools` not wired in CLI; `sessionResponse` still loopback-only | **Carried to Wave 2 (`P3-22`):** paired with the HTTPS worker data plane / off-host transport work; currently fails closed (403). |
| **M4** | Medium | Server checkpoint embedded a full copy of the catalog event log (~106 MB JSON at 100k events) and one-shot CLI commands rewrote the shared checkpoint | **Fixed (`P3-F1`, `24a868a`):** checkpoints now store compact incremental ledger and projection state without duplicating the raw event array; read-only CLI readers (`findings`, `ledger`) pass `{ readOnly: true }`; checkpoint write/read errors fail soft. |
| **M5** | Medium | `ledgerStreamProjection` and `entriesFromStreams` are library-only; CLI one-shot commands still fold the log | **Carried to Wave 2 (`P3-20` / `P3-23`):** server `core-source` uses `createIncrementalLedger()` with compact checkpoints; CLI one-shot per-stream reader migration follows with core stream backfill. |
| **M6** | Medium | `factory gate resolve --ledger-out` ignored `--head` in JSONL mode | **Fixed for local-log JSONL (`P3-F2`, `e01b291`):** matching `--head` records `accepted_untouched`, changed `--head` records `accepted_after_edits` when local verification log is present. Standalone Action JSONL carrying verified SHA directly is tracked as a small Wave 2 follow-up. |
| **M7** | Medium | Several P3-05 secondary items (private-CA MCP trust anchor, Linear >5m skew, 1 MiB batch drop, pid-namespace preview sweep, `backfill` CLI flag, local serial `gateway-stack` audit flake) were not in Wave 1 commits | **Tracked explicitly in `docs/phase-3/plan.md` Wave 2 backlog** so nothing is overstated as done. |
| **M8** | Medium | Relay SQLite file created `0644` (world-readable) | **Fixed (`P3-F1`, `24a868a`):** relay DB files are `0600` in `0700` newly created directories. |
| **M9** | Medium | `scripts/ci/workspace-imports-check.ts` scans `src/` only (267 cross-package relative imports remain in `test/` files) | **Accepted for Wave 1; test-file boundary cleanup tracked in Wave 2.** All production `src/` boundaries are enforced at 0 violations. |
| **M10** | Medium | `@<slug>` mention trigger failed when GitHub App `botLogin` ended with `[bot]` | **Fixed (`P3-F2`, `e01b291`):** matches both `@<slug>` and `@<slug>[bot]` case-insensitively. |
| **Lows** | Low | Relay token min length/trim + wildcard host without `--public-origin`; `humanReviewMs` stale schema description; Mac remote plain-HTTP; comment crash-replay spurious `:action-refused`; `queued()` merge-queue removal | **Fixed (`P3-F1` & `P3-F2`):** relay tokens trimmed & ≥16 chars, wildcard host requires `--public-origin`; `humanReviewMs` schema description updated; Mac remote plain HTTP restricted to loopback/Tailscale; comment guidance mode persisted before dispatch; `queued()` respects `removed_from_merge_queue`. (`limits.max_tokens` per-stage override remains a low follow-up.) |

## Verified clean by P3-R1
- Relay CLI `--token` refusal without echoing secrets; clean SIGTERM/SIGINT shutdown.
- Mac app owner-socket `0700`/`0600` checks; login code never logged; replica/remote never spawn/signal local processes.
- GitHub comment HMAC (`sha256=` + constant-time compare), `DirectoryView.canActAs` rechecked inside the action transaction, terminal refusal codes.
- Factory MCP `resources.request` (`kind: "mcp"` → `requires_new_stage`), child scope narrowing.
- Go and TS tailnet `WhoIs` runs before body reads; lock-free revocation persistence; `maxExpiresAt` only extends tombstones.
- Ledger fold, incremental index, and per-stream join are byte-identical on a 910-event log; checkpoint restore parity verified across all 816 split points; replicas never write.
- Monolith splits (`decide.ts` 5,927 → 35, `dispatch.ts` 4,368 → 16, `executor.ts` 2,139 → 311, `up-agents.ts` 1,861 → 711) preserved all exports with zero static runtime cycles.
- Web bundle code-splitting (`1,372 kB → 332 kB` entry; 54% less initial Inbox JS) passes browser & WebKit checks under `script-src 'self'` CSP.
