import { expect, it } from "vitest";
import { parseJsonl, projectLedger } from "../../src/index.ts";
import { gatePass, hash, makeLog, startRun } from "../support.ts";

it.skip("LED-01: import rejects an otherwise well-formed entry ID belonging to a different run", () => {
  const log = makeLog();
  const run = "r_example";
  const { runStream } = startRun(log.emit, { run });
  gatePass(log.emit, runStream, run, {
    pass: "p1",
    artifact: hash(1),
    trigger: "verify_only",
    gates: [{ gate: "tests", result: "pass" }],
    outcome: "satisfied",
  });
  const [entry] = projectLedger(log.events);
  expect(parseJsonl(JSON.stringify(entry)).entries).toHaveLength(1);
  const changed = parseJsonl(JSON.stringify({ ...entry, id: "le_other" }));
  expect(changed.problems.map((p) => p.line)).toEqual([1]);
  expect(changed.entries).toHaveLength(0);
});
