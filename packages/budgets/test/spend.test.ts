import type { LedgerEntry, Usage } from "@agentrail/contracts";
import type { SpendDelta } from "@agentrail/workflow";
import { describe, expect, it } from "vitest";
import {
  ledgerSpendDeltas,
  nonNegUsd,
  spendDeltas,
  type UsageRecord,
  usageSpendDeltas,
  utcDayWindow,
  utcMonthWindow,
} from "../src/index.ts";

const iso = (value: string) => Date.parse(value);
const WORKFLOW = "dev.issue-to-pr";

/** The repository a test record names; `repo: undefined` names none. */
const repoOf = (extra: { repo?: string | undefined }): string | undefined =>
  "repo" in extra ? extra.repo : "acme/infra";

const record = (
  eventId: string,
  runId: string,
  costUsd: number,
  at: string,
  extra: { repo?: string | undefined; groups?: string[]; usage?: Usage } = {},
): UsageRecord => {
  const repo = repoOf(extra);
  return {
    eventId,
    runId,
    workflow: WORKFLOW,
    ...(repo === undefined ? {} : { repo }),
    groups: extra.groups ?? ["platform"],
    at: iso(at),
    usage: extra.usage ?? { costUsd },
  };
};

/** A finished ledger entry for `runId`, with its run's total cost. */
function entry(runId: string, usd: number, options: { version?: number; pending?: boolean } = {}) {
  const value: LedgerEntry = {
    id: `le_${runId.slice(2)}`,
    version: options.version ?? 3,
    runId,
    workItem: { id: `w_${runId}`, repo: "acme/infra" },
    workflow: { name: WORKFLOW, version: 7, digest: "sha256:0" },
    taskKind: { value: "bugfix", basis: "work_item_class" },
    source: { kind: "harness", harness: "claude-code", models: [] },
    outcome: options.pending
      ? { value: "pending", basis: "none", edits: 0, decidedBy: "none" }
      : { value: "accepted_untouched", basis: "change_merged", edits: 0, decidedBy: "human" },
    gates: [],
    attempts: { agent: 1, gatePasses: 1, retries: 0 },
    cost: { usd, byModel: [] },
    time: { wallClockMs: 600_000 },
    createdAt: "2026-11-24T22:00:00.000Z",
    ...(options.pending ? {} : { finishedAt: "2026-11-24T23:30:00.000Z" }),
    updatedAt: "2026-11-24T23:30:00.000Z",
    provenance: { kind: "coordinator", node: "coord-a" },
  } as LedgerEntry;
  return value;
}

const groupsOf = (repo: string | undefined) => (repo === "acme/infra" ? ["platform"] : []);

describe("usage records as spend deltas", () => {
  it("makes one delta per usage record, with its event id, time and groups", () => {
    const [delta] = usageSpendDeltas([record("ev_1", "r_1", 1.25, "2026-11-25T00:00:00.000Z")]);
    expect(delta).toEqual({
      id: "ev_1",
      runId: "r_1",
      workflow: WORKFLOW,
      repo: "acme/infra",
      groups: ["platform"],
      usd: 1.25,
      at: iso("2026-11-25T00:00:00.000Z"),
    } satisfies SpendDelta);
  });

  it("counts a usage event once, however many times it arrives", () => {
    const once = record("ev_1", "r_1", 2, "2026-11-25T10:00:00.000Z");
    const deltas = usageSpendDeltas([once, { ...once }, once]);
    expect(deltas.map((d) => d.id)).toEqual(["ev_1"]);
    expect(deltas.reduce((sum, d) => sum + d.usd, 0)).toBe(2);
  });

  it("keeps a repository-less run without a repo key", () => {
    const deltas = usageSpendDeltas([
      record("ev_2", "r_2", 1, "2026-11-25T10:00:00.000Z", { repo: undefined }),
    ]);
    expect(deltas[0]).not.toHaveProperty("repo");
  });

  it("counts a negative, NaN or infinite cost as nothing", () => {
    const deltas = usageSpendDeltas([
      record("ev_3", "r_3", -4, "2026-11-25T10:00:00.000Z"),
      record("ev_4", "r_3", Number.NaN, "2026-11-25T10:00:00.000Z"),
      record("ev_5", "r_3", Number.POSITIVE_INFINITY, "2026-11-25T10:00:00.000Z"),
    ]);
    expect(deltas.map((d) => d.usd)).toEqual([0, 0, 0]);
    expect(nonNegUsd(0.5)).toBe(0.5);
  });

  it("keeps a run that crosses midnight as two deltas, each in its own UTC day", () => {
    const deltas = usageSpendDeltas([
      record("ev_6", "r_cross", 4, "2026-11-24T23:30:00.000Z"),
      record("ev_7", "r_cross", 3, "2026-11-25T00:10:00.000Z"),
    ]);
    const today = utcDayWindow(iso("2026-11-25T12:00:00.000Z"));
    const inToday = deltas.filter((d) => d.at >= today.start && d.at < today.end);
    expect(inToday.map((d) => d.id)).toEqual(["ev_7"]);
  });
});

describe("ledger entries as spend deltas", () => {
  it("gives a finished run's cost not covered by usage records one residual delta", () => {
    const usage = usageSpendDeltas([record("ev_10", "r_10", 3, "2026-11-24T22:00:00.000Z")]);
    const residual = ledgerSpendDeltas([entry("r_10", 5)], usage, groupsOf);
    expect(residual).toEqual([
      {
        id: "ledger:le_10",
        runId: "r_10",
        workflow: WORKFLOW,
        repo: "acme/infra",
        groups: ["platform"],
        usd: 2,
        at: iso("2026-11-24T23:30:00.000Z"),
      },
    ]);
  });

  it("adds nothing when usage records already cover the run's cost, or more", () => {
    const usage = usageSpendDeltas([
      record("ev_11", "r_11", 3, "2026-11-24T22:00:00.000Z"),
      record("ev_12", "r_11", 3, "2026-11-24T22:10:00.000Z"),
    ]);
    expect(ledgerSpendDeltas([entry("r_11", 5)], usage, groupsOf)).toEqual([]);
  });

  it("adds a whole run's cost when no usage record of this node covers it", () => {
    const [delta] = ledgerSpendDeltas([entry("r_12", 7)], [], groupsOf);
    expect(delta?.usd).toBe(7);
  });

  it("adds nothing for a pending entry: its spend is still arriving as usage records", () => {
    expect(ledgerSpendDeltas([entry("r_13", 7, { pending: true })], [], groupsOf)).toEqual([]);
  });

  it("uses only the highest version of an entry", () => {
    const older = entry("r_14", 1, { version: 1 });
    const newer = entry("r_14", 4, { version: 2 });
    const deltas = ledgerSpendDeltas([newer, older], [], groupsOf);
    expect(deltas.map((d) => d.usd)).toEqual([4]);
  });

  it("never counts a negative residual", () => {
    const usage = usageSpendDeltas([record("ev_15", "r_15", 9, "2026-11-24T22:00:00.000Z")]);
    expect(ledgerSpendDeltas([entry("r_15", 5)], usage, groupsOf)).toEqual([]);
  });
});

describe("spendDeltas: usage and ledger together", () => {
  it("counts a run's spend once when its usage and its ledger entry both describe it", () => {
    const deltas = spendDeltas({
      usage: [
        record("ev_20", "r_20", 1, "2026-11-24T22:00:00.000Z"),
        record("ev_21", "r_20", 2, "2026-11-24T22:30:00.000Z"),
      ],
      ledger: [entry("r_20", 3)],
      groupsOf,
    });
    expect(deltas.reduce((sum, d) => sum + d.usd, 0)).toBe(3);
    expect(deltas.map((d) => d.id)).toEqual(["ev_20", "ev_21"]);
  });

  it("adds an imported run's cost, which its usage records don't cover, as a residual", () => {
    const deltas = spendDeltas({
      usage: [record("ev_22", "r_22", 1, "2026-11-24T22:00:00.000Z")],
      ledger: [entry("r_22", 4), entry("r_23", 6)],
      groupsOf,
    });
    expect(deltas.reduce((sum, d) => sum + d.usd, 0)).toBe(1 + 3 + 6);
    expect(new Set(deltas.map((d) => d.id)).size).toBe(deltas.length);
  });
});

describe("UTC windows", () => {
  it("starts the day at 00:00:00.000 UTC and ends it at the next midnight, exclusive", () => {
    const window = utcDayWindow(iso("2026-11-25T23:59:59.999Z"));
    expect(window).toEqual({
      start: iso("2026-11-25T00:00:00.000Z"),
      end: iso("2026-11-26T00:00:00.000Z"),
    });
    expect(utcDayWindow(iso("2026-11-26T00:00:00.000Z")).start).toBe(window.end);
  });

  it("covers the calendar month in UTC, year ends included", () => {
    expect(utcMonthWindow(iso("2026-11-30T23:59:59.999Z"))).toEqual({
      start: iso("2026-11-01T00:00:00.000Z"),
      end: iso("2026-12-01T00:00:00.000Z"),
    });
    expect(utcMonthWindow(iso("2026-12-31T23:00:00.000Z")).end).toBe(
      iso("2027-01-01T00:00:00.000Z"),
    );
  });
});
