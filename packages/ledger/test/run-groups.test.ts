/**
 * A ledger entry carries the groups its run.created recorded (`run.created.groups`, the groups
 * owning the repository when the run was created), for Insights by group (P2-44). The events are
 * built here, so the reducer and `entriesOf` are tested on the log's own shape.
 */
import type { EventEnvelope, LedgerEntry } from "@agentrail/contracts";
import { describe, expect, it } from "vitest";
import { entriesOf, foldLedger, insightsByGroup, projectLedger } from "../src/index.ts";
import { hash, makeLog, status } from "./support.ts";

type Created = { run: string; groups?: string[] | undefined };

/** A finished run: its work item, its run.created (with `groups` when given), and its final status. */
function finishedRun(emit: ReturnType<typeof makeLog>["emit"], spec: Created) {
  const workItem = `w_${spec.run.slice(2)}`;
  const runStream = `run:${spec.run}`;
  emit("work_item.created", `work_item:${workItem}`, {
    workItem: {
      id: workItem,
      title: `Work for ${spec.run}`,
      source: {
        type: "github.pull_request_labeled",
        externalId: "#913",
        url: "https://github.com/acme/web/pull/913",
      },
      requester: { kind: "user", id: "bob" },
      domain: "software",
      repo: "acme/web",
      labels: [],
      createdAt: "2026-11-02T09:00:00.000Z",
    },
  });
  emit("run.created", runStream, {
    runId: spec.run,
    workItemId: workItem,
    template: { name: "dev.verify-pr", version: 3, digest: hash("d1") },
    configDigest: hash("c1"),
    initiator: { kind: "system", id: "intake" },
    ...(spec.groups === undefined ? {} : { groups: spec.groups }),
  });
  status(emit, runStream, spec.run, "queued", "succeeded");
}

function logOf(runs: Created[]): EventEnvelope[] {
  const log = makeLog();
  for (const run of runs) finishedRun(log.emit, run);
  return log.events;
}

const byRun = (entries: LedgerEntry[], run: string) => {
  const entry = entries.find((e) => e.runId === run);
  if (!entry) throw new Error(`no entry for ${run}`);
  return entry;
};

describe("ledger entries and run.created.groups", () => {
  it("an entry carries the groups its run.created recorded", () => {
    const entries = projectLedger(logOf([{ run: "r_1", groups: ["platform", "web"] }]));
    expect(byRun(entries, "r_1").groups).toEqual(["platform", "web"]);
  });

  it("an entry whose run.created has no groups (solo mode) has no groups field", () => {
    const entries = projectLedger(logOf([{ run: "r_1" }]));
    expect("groups" in byRun(entries, "r_1")).toBe(false);
  });

  it("a run.created with an empty list (no owning group) gives an empty list, not an absence", () => {
    const entries = projectLedger(logOf([{ run: "r_1", groups: [] }]));
    expect(byRun(entries, "r_1").groups).toEqual([]);
  });

  it("each entry carries its own run's groups", () => {
    const entries = projectLedger(
      logOf([
        { run: "r_1", groups: ["web"] },
        { run: "r_2", groups: ["ops", "web"] },
        { run: "r_3" },
      ]),
    );
    expect(byRun(entries, "r_1").groups).toEqual(["web"]);
    expect(byRun(entries, "r_2").groups).toEqual(["ops", "web"]);
    expect("groups" in byRun(entries, "r_3")).toBe(false);
  });

  it("survives a replay: a log folded again keeps the groups its run.created recorded", () => {
    const events = logOf([{ run: "r_1", groups: ["platform"] }]);
    const once = entriesOf(foldLedger(events));
    const again = entriesOf(foldLedger([...events, ...events]));
    expect(byRun(once, "r_1").groups).toEqual(["platform"]);
    expect(byRun(again, "r_1").groups).toEqual(["platform"]);
  });

  it("insightsByGroup over entries built from events counts each run in the groups it was created with", () => {
    const entries = projectLedger(
      logOf([
        { run: "r_1", groups: ["web"] },
        { run: "r_2", groups: ["ops", "web"] },
        { run: "r_3" },
      ]),
    );
    const result = insightsByGroup(entries);
    expect(result.groups.map((g) => [g.group, g.insights.runs])).toEqual([
      ["ops", 1],
      ["web", 2],
    ]);
    expect(result.ungrouped).toBe(1);
  });
});
