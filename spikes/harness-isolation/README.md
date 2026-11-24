# Harness isolation spike (P0-04)

Prepared without a live run. [ADR-0002](../../docs/decisions/0002-harness-isolation.md) has the recipe, the matrix, the threat model and the live checks for Phase 1.

```sh
source ~/.nvm/nvm.sh && nvm use && bun install
bun run.ts                         # dry run: build every environment, validate the canary repo, print the commands
bun run.ts --scenario claude.recipe --json
SF_ALLOW_LIVE=1 bun run.ts --live  # LIVE: calls a model through the proxy. Not run in Phase 0.
npx vitest run && bun test         # unit tests, on Node 24 and on Bun
bun src/write-expectations.ts      # regenerate expectations.json
```

| Path | What it is |
| --- | --- |
| `canary/` | The fixture: `repo/` (untrusted target repo), `devhome/` (stand-in for the developer's home), `extra/` (an `--add-dir`), `factory/` (what the factory writes into a run) |
| `src/canaries.ts` | The catalog: one entry per canary, with the channel that shows it loaded |
| `src/scenarios.ts` | The matrix rows: which isolation settings each scenario turns on |
| `src/expectations.ts` | What should load in each scenario, with the doc link for each cell |
| `expectations.json` | The same, machine-readable (generated; a test fails if it drifts) |
| `src/compare.ts` | Parsers for `system/init`, the probe log and Codex output, and the comparison |
| `src/commands.ts` | Builds each harness command and its clean environment; `assertNoModelKeys` |
| `src/env.ts` | Fixture validation and building the per-scenario directories |
| `run.ts` | The runner |
| `test/samples.ts` | Hand-written sample outputs, marked "from docs" |

The runner builds under `$TMPDIR/sf-p0-04-harness-isolation` unless `--out` says otherwise. Live mode listens on 127.0.0.1:55610 (this task's range is 55600-55699). It starts no containers.

The root `tsconfig.json`, `vitest.config.ts` and `test:bun` script don't cover `spikes/`, so run the spike's tests and typecheck from here (`npx tsc -p tsconfig.json`).
