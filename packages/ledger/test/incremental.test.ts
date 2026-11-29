import type { EventEnvelope } from "@agentrail/contracts";
import fc from "fast-check";
import { expect, it } from "vitest";
import {
  createIncrementalLedger,
  entriesFromStreams,
  initialLedgerState,
  type LedgerStreamRow,
  ledgerStreamProjection as projection,
  projectLedger,
  reduceLedger,
} from "../src/index.ts";
import { interleave, scenario, streamsOf } from "./scenarios.ts";
import { exampleEvents, makeLog, startRun, status } from "./support.ts";

const examples = exampleEvents();
const fanout = makeLog("fan");
startRun(fanout.emit, { run: "r_c5v9" });
const fanoutStream = [...fanout.events, ...examples.filter((e) => e.stream === "run:r_c5v9")];
fanoutStream.push(status(fanout.emit, "run:r_c5v9", "r_c5v9", "running", "succeeded"));
const imports = examples.filter((e) => e.type === "ledger.entry_imported");
const retries = examples.filter((e) => e.type === "stage.retry_scheduled");
fanoutStream.splice(
  -1,
  0,
  ...retries.map((e) => ({
    ...e,
    stream: "run:r_c5v9",
    payload: { ...(e.payload as object), runId: "r_c5v9" },
  })),
);

function applyRow(rows: Map<string, LedgerStreamRow>, event: EventEnvelope) {
  const before = rows.get(event.stream) ?? projection.initial;
  const after = projection.reduce(before, event);
  if (after !== before) rows.set(event.stream, JSON.parse(JSON.stringify(after)));
}

it("joins persisted stream rows and the live index to byte-identical entries at arbitrary log cuts", () => {
  fc.assert(
    fc.property(scenario, fc.boolean(), fc.nat(), ({ runs, picks }, inlineIntake, cut) => {
      const streams = streamsOf(runs);
      if (inlineIntake) {
        for (const stream of streams.filter((s) => s[0]?.type === "work_item.created")) {
          const created = stream.shift();
          const run = streams.find(
            (s) => s[0]?.type === "run.created" && s[0].node === created?.node,
          );
          if (run?.[0] && created) run.unshift({ ...created, stream: run[0].stream });
        }
      }
      const importer = makeLog("importer");
      const localImports = projectLedger(streams.flat()).map((entry) =>
        importer.emit("ledger.entry_imported", "ledger:import", { entry }),
      );
      const log = interleave(
        [...streams, fanoutStream, [...imports, ...localImports, ...imports]],
        picks,
      );
      const index = createIncrementalLedger();
      const rows = new Map<string, LedgerStreamRow>();
      const options = { provenance: { kind: "coordinator" as const } };
      function check(length: number) {
        const expected = JSON.stringify(projectLedger(log.slice(0, length), options));
        expect(JSON.stringify(index.entries(options))).toBe(expected);
        expect(JSON.stringify(entriesFromStreams([...rows.values()].reverse(), options))).toBe(
          expected,
        );
      }
      const cutoff = cut % log.length;
      for (const [i, event] of log.entries()) {
        if (i === cutoff) check(i);
        applyRow(rows, event);
        index.apply(event);
      }
      check(log.length);
    }),
    { numRuns: 100 },
  );
});

it("updates one run among 2048 without enumerating historical run records", () => {
  const rows = new Map<string, LedgerStreamRow>();
  const index = createIncrementalLedger();
  const log = makeLog();
  const initial = initialLedgerState();
  let enumerations = 0;
  initial.runs = new Proxy(initial.runs, {
    ownKeys(target) {
      enumerations++;
      return Reflect.ownKeys(target);
    },
  });
  let global = initial;
  for (let i = 0; i < 2048; i++) {
    const runId = `r_${i}`;
    startRun(log.emit, { run: runId });
    status(log.emit, `run:${runId}`, runId, "running", "succeeded");
    for (const event of log.events.splice(0)) {
      applyRow(rows, event);
      index.apply(event);
      global = reduceLedger(global, event);
    }
  }
  const untouched = rows.get("run:r_1");
  const previous = global;
  const event = { ...(retries[0] as EventEnvelope), stream: "run:r_0", payload: { runId: "r_0" } };
  applyRow(rows, event);
  index.apply(event);
  global = reduceLedger(global, event);
  expect(enumerations).toBe(0);
  expect(rows.get("run:r_1")).toBe(untouched);
  expect(Object.keys(rows.get(event.stream)?.runs ?? {})).toEqual(["r_0"]);
  expect(previous.runs.r_0?.retries).toBe(0);
  expect(global.runs.r_0?.retries).toBe(1);
  expect(global.runs.r_1).toBe(previous.runs.r_1);
  const entries = index.entries();
  expect(entries).toHaveLength(2048);
  expect(JSON.stringify(entries)).toBe(JSON.stringify(entriesFromStreams(rows.values())));
});

it("can join competing work-item writes in the store's append order even when HLC order differs", () => {
  const a = makeLog("a");
  const b = makeLog("b");
  const { workItem } = startRun(a.emit, { run: "r_first", workItem: "w_shared", class: "feat" });
  startRun(b.emit, { run: "r_second", workItem, class: "docs" });
  const streamFor = (run: string, events: EventEnvelope[]) =>
    events.map((e) => ({ ...e, stream: `run:${run}` }));
  for (const [log, run, cls] of [
    [a, "r_first", "docs"],
    [b, "r_second", "bugfix"],
  ] as const) {
    log.emit("work_item.classified", `run:${run}`, { workItemId: workItem, class: cls });
    status(log.emit, `run:${run}`, run, "running", "succeeded");
  }
  fc.assert(
    fc.property(fc.array(fc.nat(), { minLength: 1, maxLength: 16 }), (picks) => {
      const log = interleave(
        [streamFor("r_first", a.events), streamFor("r_second", b.events)],
        picks,
      );
      const rows = new Map<string, LedgerStreamRow>();
      const index = createIncrementalLedger();
      const positions = new Map(log.map((e, i) => [e.id, i]));
      for (const e of log) {
        applyRow(rows, e);
        index.apply(e);
      }
      const actual = entriesFromStreams(rows.values(), {
        compareEventOrder: (a, b) => Number(positions.get(a)) - Number(positions.get(b)),
      });
      const expected = JSON.stringify(projectLedger(log));
      expect(JSON.stringify(actual)).toBe(expected);
      expect(JSON.stringify(index.entries())).toBe(expected);
    }),
  );
});
