/**
 * Two identity rules at the ledger's edges (P1-R1a LED-01, LED-02): an entry's id belongs to its
 * run, and a merge is measured against the head commit it landed, not only its optional hash.
 */
import type { LedgerEntry } from "@agentrail/contracts";
import { describe, expect, it } from "vitest";
import {
  entryIdFor,
  foldLedger,
  hasDerivedId,
  importFacts,
  planImport,
  projectLedger,
  reduceLedger,
} from "../src/index.ts";
import { type Emit, gatePass, gitSha, hash, makeLog, startRun } from "./support.ts";

const RUN = "r_led";

function recordArtifact(emit: Emit, runStream: string, artifact: string, commit: string) {
  emit("artifact.recorded", runStream, {
    manifest: {
      hash: artifact,
      name: "change",
      type: "git/pull_request",
      schemaVersion: 1,
      producedBy: { runId: RUN, stage: { id: "verify", attempt: 1 } },
      derivedFrom: [],
      sizeBytes: 0,
      sensitivity: "normal",
      git: { repo: "acme/web", commit },
      createdAt: "2026-11-02T09:00:00.000Z",
    },
  });
}

/** A verify-only run whose pass on B (commit b) was satisfied; `extra` runs before the merge. */
function verifiedRun(options: { record?: boolean; extra?: (emit: Emit, stream: string) => void }) {
  const log = makeLog();
  const { runStream } = startRun(log.emit, { run: RUN });
  if (options.record !== false) recordArtifact(log.emit, runStream, hash("b"), gitSha("b"));
  gatePass(log.emit, runStream, RUN, {
    pass: "p1",
    artifact: hash("b"),
    gates: [{ gate: "tests", result: "pass" }],
    outcome: "satisfied",
  });
  options.extra?.(log.emit, runStream);
  return { log, runStream };
}

function mergeAt(
  log: ReturnType<typeof makeLog>,
  runStream: string,
  headSha: string,
  artifactHash?: string,
) {
  log.emit("change.resolved", runStream, {
    runId: RUN,
    resolution: "merged",
    headSha,
    ...(artifactHash === undefined ? {} : { artifactHash }),
    observedVia: "action",
  });
  const [entry] = projectLedger(log.events);
  return entry?.outcome;
}

describe("a merge's head commit (LED-02)", () => {
  it("a merge at the verified head, reported by commit only, is untouched", () => {
    const { log, runStream } = verifiedRun({});
    expect(mergeAt(log, runStream, gitSha("b"))).toMatchObject({
      value: "accepted_untouched",
      edits: 0,
    });
  });

  it("a merge at a head no recorded artifact had is an edit", () => {
    const { log, runStream } = verifiedRun({});
    expect(mergeAt(log, runStream, gitSha("e"))).toMatchObject({
      value: "accepted_after_edits",
      edits: 1,
    });
  });

  it("a hash that a different commit had is an edit too", () => {
    const { log, runStream } = verifiedRun({});
    expect(mergeAt(log, runStream, gitSha("e"), hash("b"))).toMatchObject({
      value: "accepted_after_edits",
    });
    const fresh = verifiedRun({});
    expect(mergeAt(fresh.log, fresh.runStream, gitSha("b"), hash("b"))).toMatchObject({
      value: "accepted_untouched",
    });
  });

  it("a recorded head no pass saw is an edit", () => {
    const { log, runStream } = verifiedRun({
      extra: (emit, stream) => recordArtifact(emit, stream, hash("c"), gitSha("c")),
    });
    expect(mergeAt(log, runStream, gitSha("c"))).toMatchObject({
      value: "accepted_after_edits",
      edits: 1,
    });
  });

  it("without recorded commits only the hash can be compared, as before", () => {
    const { log, runStream } = verifiedRun({ record: false });
    expect(mergeAt(log, runStream, gitSha("e"))).toMatchObject({ value: "accepted_untouched" });
  });

  it("the first recording of an artifact's commit stands", () => {
    const { log, runStream } = verifiedRun({
      extra: (emit, stream) => recordArtifact(emit, stream, hash("b"), gitSha("f")),
    });
    expect(foldLedger(log.events).runs[RUN]?.commits).toEqual({ [hash("b")]: gitSha("b") });
    expect(mergeAt(log, runStream, gitSha("b"))).toMatchObject({ value: "accepted_untouched" });
  });
});

describe("entry ids belong to their run (LED-01)", () => {
  function entry(): LedgerEntry {
    const { log, runStream } = verifiedRun({});
    mergeAt(log, runStream, gitSha("b"));
    const [first] = projectLedger(log.events);
    if (!first) throw new Error("expected an entry");
    return first;
  }

  it("derives the id from the run id", () => {
    const e = entry();
    expect(e.id).toBe(entryIdFor(RUN));
    expect(hasDerivedId(e)).toBe(true);
    expect(hasDerivedId({ ...e, id: "le_other" })).toBe(false);
  });

  it("planImport refuses a mismatched entry and reports it", () => {
    const e = entry();
    const other = { ...e, id: "le_other" };
    const plan = planImport([], [other, e]);
    expect(plan.entries.map((x) => x.id)).toEqual([e.id]);
    expect(plan.changed.map((x) => x.id)).toEqual([e.id]);
    expect(plan.report.rejected).toEqual([{ id: "le_other", runId: RUN }]);
  });

  it("the reducer ignores an imported entry under another run's id", () => {
    const e = entry();
    const log = makeLog("n2");
    for (const fact of importFacts([{ ...e, id: "le_other" }, e])) {
      log.emit(fact.type, "ledger:imports", fact.payload);
    }
    let state = foldLedger([]);
    for (const event of log.events) state = reduceLedger(state, event);
    expect(Object.keys(state.imported)).toEqual([e.id]);
  });
});
