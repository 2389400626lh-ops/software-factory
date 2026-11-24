/**
 * Regenerates fixtures/golden/*.events.json: the normalized events each
 * fixture turn maps to. Run after an intended mapper change, then review the
 * diff by eye. `bun run goldens` from packages/harness.
 */
import { writeFileSync } from "node:fs";
import { loadManifest } from "../src/testkit/support.ts";
import { goldenPath, goldenReplay } from "../test/golden-replay.ts";

let count = 0;
for (const scenario of loadManifest().scenarios) {
  scenario.turns.forEach((_, i) => {
    const { events } = goldenReplay(scenario, i);
    writeFileSync(goldenPath(scenario.name, i), `${JSON.stringify(events, null, 2)}\n`);
    count += 1;
  });
}
console.log(`wrote ${count} golden files`);
