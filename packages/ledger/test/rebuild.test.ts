import { type LedgerEntry, validate } from "@agentrail/contracts";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  entriesOf,
  foldLedger,
  initialLedgerState,
  type LedgerState,
  projectLedger,
  reduceLedger,
} from "../src/index.ts";
import { buildRun, interleave, runScript, scenario, streamsOf } from "./scenarios.ts";
import { makeLog } from "./support.ts";

describe("rebuilding the ledger", () => {
  it("gives the same entries however streams interleave", () => {
    fc.assert(
      fc.property(scenario, ({ runs, picks }) => {
        const streams = streamsOf(runs);
        const sequential = projectLedger(streams.flat());
        const interleaved = projectLedger(interleave(streams, picks));
        expect(interleaved).toEqual(sequential);
      }),
      { numRuns: 150 },
    );
  });

  it("equals the incremental state kept as JSON between events, as the projection store does", () => {
    fc.assert(
      fc.property(scenario, ({ runs, picks }) => {
        const events = interleave(streamsOf(runs), picks);
        let stored = JSON.stringify(initialLedgerState());
        for (const event of events) {
          stored = JSON.stringify(reduceLedger(JSON.parse(stored) as LedgerState, event));
        }
        const rebuilt = foldLedger(events);
        expect(JSON.parse(stored)).toEqual(rebuilt);
        expect(entriesOf(JSON.parse(stored) as LedgerState)).toEqual(entriesOf(rebuilt));
      }),
      { numRuns: 150 },
    );
  });

  it("yields only valid entries, with versions that never go down, after every event", () => {
    fc.assert(
      fc.property(scenario, ({ runs, picks }) => {
        const events = interleave(streamsOf(runs), picks);
        let state = initialLedgerState();
        const versions = new Map<string, number>();
        for (const event of events) {
          state = reduceLedger(state, event);
          for (const entry of entriesOf(state)) {
            const result = validate("LedgerEntry", entry);
            expect(result.ok ? [] : result.errors, entry.id).toEqual([]);
            expect(entry.version).toBeGreaterThanOrEqual(versions.get(entry.id) ?? 0);
            versions.set(entry.id, entry.version);
          }
        }
      }),
      { numRuns: 60 },
    );
  });

  it("builds only catalog-valid events (so the properties above test real logs)", () => {
    fc.assert(
      fc.property(scenario, ({ runs }) => {
        for (const event of streamsOf(runs).flat()) {
          const result = validate("Event", event);
          expect(result.ok ? [] : result.errors, `${event.id} ${event.type}`).toEqual([]);
        }
      }),
      { numRuns: 40 },
    );
  });

  it("folds imported entries the same in any order and any number of times", () => {
    fc.assert(
      fc.property(
        fc.array(runScript, { minLength: 1, maxLength: 4 }),
        fc.array(fc.nat(), { minLength: 1, maxLength: 20 }),
        (runs, picks) => {
          // Each run, finished, then imported from two machines that saw different amounts of it.
          const imported: LedgerEntry[] = runs.flatMap((script, i) => {
            const events = buildRun(i, { ...script, end: "merged" }).flat();
            const partial = projectLedger(events.slice(0, -1));
            return [...projectLedger(events), ...partial];
          });
          const log = makeLog("importer");
          const facts = imported.map((entry) =>
            log.emit("ledger.entry_imported", "ledger:import", { entry }),
          );
          const shuffled = interleave(
            facts.map((f) => [f]),
            picks,
          );
          const twice = [...shuffled, ...facts];
          expect(projectLedger(shuffled)).toEqual(projectLedger(facts));
          expect(projectLedger(twice)).toEqual(projectLedger(facts));
        },
      ),
      { numRuns: 80 },
    );
  });
});
