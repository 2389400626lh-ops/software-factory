# Third-party code

Code copied or adapted from other projects. Each entry pins the exact commit we copied from. We never track upstream `main`.

| What | Source | Commit | License | Where it lives here |
| ---- | ------ | ------ | ------- | ------------------- |
| —    | —      | —      | —       | —                   |
| affectUI free items (37 components) | https://www.affectui.com/r/{name}.json | hashes in `apps/web/affectui.lock.json` | MIT | `apps/web/src/components/ui/` |
| affectUI Pro items (40 components) | https://www.affectui.com/r/{name}.json (paid, needs a seat) | hashes in `apps/web/affectui.lock.json` | [affectUI Pro license](https://www.affectui.com/license): allowed inside this product with the notice at the top of each file; never published on its own, as a package, or in a UI kit or component library | `apps/web/src/components/ui/` |
| T3 Code recorded Claude Code transcripts (8 scenarios: `simple`, `tool_call_read_only`, `tool_call_denied_write`, `command_output_streaming`, `multi_turn`, `claude_result_is_error`, `usage_limit`, `turn_interrupt`). Only the `emit_inbound` frames were copied, which are Claude Code stream-json stdout lines. They are re-serialized one per line and split per turn, and one recorder-only `permission.request` frame was dropped | https://github.com/pingdotgg/t3code/tree/f9b19a7f855b7e10f057cab6b4bc17ea43188623/apps/server/src/orchestration-v2/testkit/fixtures | f9b19a7f855b7e10f057cab6b4bc17ea43188623 | MIT (notice kept in `packages/harness/fixtures/claude/LICENSE.t3code`) | `packages/harness/fixtures/claude/*.jsonl` (marked `recorded` in `fixtures/manifest.json`) |
| T3 Code `ProviderAdapterV2` interface and `OrchestrationV2ProviderCapabilities` matrix: design adapted, no code copied (rewritten in plain TypeScript, cut down) | https://github.com/pingdotgg/t3code/blob/f9b19a7f855b7e10f057cab6b4bc17ea43188623/packages/provider-core/src/server/ProviderAdapter.ts and .../packages/contracts/src/orchestrationV2.ts | f9b19a7f855b7e10f057cab6b4bc17ea43188623 | MIT | `packages/harness/src/driver.ts`, `packages/harness/src/capabilities.ts` |
