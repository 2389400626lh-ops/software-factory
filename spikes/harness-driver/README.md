# Spike: harness driver (P0-03)

Evidence for [ADR-0001](../../docs/decisions/0001-harness-driver.md). The contract and drivers live in [`packages/harness`](../../packages/harness).

| File | What it does |
| --- | --- |
| `run.ts` | Reproduction script. Replays every fixture through the thin exec driver and the fake harness as real child processes. Measures interrupt latency (default timing) and per-turn overhead. Writes `results/<runtime>.json`. No live agents, no keys. |
| `model-proxy.ts` | Minimal model-key proxy: the §5.6 base-URL pattern. `--self-test` checks it offline on 127.0.0.1:55500–55501. |
| `live-check.ts` | ADR-0001's Phase 1 live checks (L1–L6). Prints `skipped` unless `FACTORY_ALLOW_LIVE_AGENT_RUNS=1`. **Not run in Phase 0.** |
| `rivet-vs-exec.md` | The written comparison of Rivet Sandbox Agent and the thin exec driver. |

```sh
source ~/.nvm/nvm.sh && nvm use && bun install
cd spikes/harness-driver
bun run.ts && node run.ts          # both must print "20/20 pass"
node model-proxy.ts --self-test    # three "pass" lines
bun live-check.ts                  # prints "skipped" in Phase 0
```
