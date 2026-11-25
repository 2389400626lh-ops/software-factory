import { validate } from "@agentrail/contracts";
import { describe, expect, it } from "vitest";
import { createProjection, memorySource } from "../src/index.ts";
import { demoEvents, demoLive, OWNER } from "./helpers.ts";

function issues(kind: "RunSummary" | "EvidenceCard" | "InboxItem" | "Event", doc: unknown) {
  const r = validate(kind, doc);
  return r.ok ? [] : r.errors.map((e) => `${e.pointer} ${e.message}`);
}

describe("demo data", () => {
  it("is valid catalog events", () => {
    const events = [...demoEvents(), ...demoLive()];
    expect(events.length).toBeGreaterThan(50);
    for (const e of events) expect(issues("Event", e), `${e.id} ${e.type}`).toEqual([]);
  });

  it("projects into read models that match the v1beta1 schemas", async () => {
    const source = memorySource(demoEvents(), { owner: OWNER });
    const runs = await source.listRuns();
    expect(runs.map((r) => [r.id, r.status])).toEqual([
      ["r_demo925", "verifying"],
      ["r_demo902", "blocked"],
      ["r_demo921", "awaiting_input"],
      ["r_demo917", "blocked"],
      ["r_demo913", "awaiting_approval"],
    ]);
    for (const run of runs) {
      expect(issues("RunSummary", run), run.id).toEqual([]);
      const detail = await source.getRun(run.id);
      for (const card of detail?.evidence ?? [])
        expect(issues("EvidenceCard", card), run.id).toEqual([]);
    }
    const inbox = await source.inbox();
    for (const item of inbox) expect(issues("InboxItem", item), item.id).toEqual([]);
    expect(inbox.map((i) => [i.kind, i.run.id])).toEqual([
      ["blocked", "r_demo917"],
      ["inconclusive", "r_demo921"],
      ["blocked", "r_demo902"],
    ]);
  });
});

describe("projection", () => {
  it("keeps one evidence card per artifact version, newest first, with history", async () => {
    const source = memorySource(demoEvents(), { owner: OWNER });
    const detail = await source.getRun("r_demo913");
    expect(detail?.evidence).toHaveLength(2);
    const [current, first] = detail?.evidence ?? [];
    expect(current?.approving[0]?.version).toBe(2);
    expect(current?.approving[0]?.label).toBe("PR #913");
    expect(current?.gateSummary).toMatchObject({ total: 7, passed: 6, advisory: 1, pending: 0 });
    expect(current?.history).toEqual([
      expect.objectContaining({
        attempt: 1,
        outcome: "gate_failed",
        failedGates: ["fail_to_pass"],
      }),
    ]);
    expect(first?.approving[0]?.version).toBe(1);
    // The first pass stopped at fail_to_pass, so the judge stayed pending.
    expect(first?.gates.find((g) => g.name === "ai_review")?.state).toBe("pending");
    expect(detail?.run.gates).toEqual(current?.gateSummary);
    expect(detail?.run.artifact?.hash).toBe(current?.approving[0]?.hash);
    expect(detail?.run.waiting?.owner).toEqual(OWNER);
  });

  it("returns the run's events in log order", async () => {
    const events = demoEvents();
    const source = memorySource(events, { owner: OWNER });
    const detail = await source.getRun("r_demo917");
    const ids = events
      .filter(
        (e) =>
          e.stream === "run:r_demo917" ||
          ("runId" in (e.payload as object) &&
            (e.payload as { runId: string }).runId === "r_demo917"),
      )
      .map((e) => e.id);
    expect(detail?.events.map((e) => e.id)).toEqual(ids);
    expect(detail?.events[0]?.type).toBe("run.created");
  });

  it("is a pure fold: duplicates are ignored and getters return copies", async () => {
    const events = demoEvents();
    const p = createProjection({ owner: OWNER });
    for (const e of events) p.apply(e);
    const before = p.listRuns();
    for (const e of events) expect(p.apply(e)).toBe(false);
    const after = p.listRuns();
    expect(after).toEqual(before);
    (after[0] as { status: string }).status = "failed";
    expect(p.listRuns()).toEqual(before);
  });

  it("applies live events: the verifying run finishes", async () => {
    const source = memorySource(demoEvents(), { owner: OWNER });
    expect((await source.getRun("r_demo925"))?.run.gates.pending).toBe(3);
    source.append(demoLive());
    const run = (await source.getRun("r_demo925"))?.run;
    expect(run?.status).toBe("awaiting_approval");
    expect(run?.gates).toMatchObject({ total: 7, passed: 7, pending: 0 });
    expect(issues("RunSummary", run)).toEqual([]);
  });

  it("rejects an event that is not in the catalog", () => {
    const source = memorySource([], { owner: OWNER });
    const [first] = demoEvents();
    expect(() => source.append([{ ...first, type: "made.up" } as never])).toThrow(/not a valid/);
  });

  it("drops resolved asks and final runs from the inbox", async () => {
    const events = demoEvents();
    const source = memorySource(events, { owner: OWNER });
    const last = events.at(-1);
    const card = (await source.getRun("r_demo921"))?.evidence[0];
    source.append([
      {
        id: "demo:9001",
        node: "demo",
        seq: 9001,
        hlc: `${"9".repeat(13).padStart(16, "0")}-0000000000-demo`,
        type: "gate.inconclusive_resolved",
        typeVersion: 1,
        stream: "run:r_demo921",
        actor: { kind: "user", id: "owner" },
        occurredAt: last?.occurredAt ?? "",
        payload: {
          runId: "r_demo921",
          stage: { id: "verify", attempt: 1 },
          gate: "ai_review",
          artifactHash: card?.approving[0]?.hash ?? "",
          resolution: "pass",
          reason: "The CSV columns match the spec.",
        },
      },
    ]);
    const inbox = await source.inbox();
    expect(inbox.some((i) => i.run.id === "r_demo921")).toBe(false);
  });
});
