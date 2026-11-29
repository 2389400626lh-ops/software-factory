// The Wave 8 fields (schemas/v1beta1/CHANGELOG.md, "Wave 8 contracts"), written by the engine and
// read back by the fold, the server's read models and the ledger; and old logs still replaying.
import type { EventEnvelope, FactoryEvent } from "@agentrail/contracts";
import { validate } from "@agentrail/contracts";
import { projectLedger } from "@agentrail/ledger";
import { describe, expect, it } from "vitest";
import { createProjection } from "../../server/src/projection.ts";
import { foldLog } from "../src/index.ts";
import { owner, requester, reviewer, setup } from "./fixture.ts";

const ofType = <T extends FactoryEvent["type"]>(events: FactoryEvent[], type: T) =>
  events.filter((e): e is Extract<FactoryEvent, { type: T }> => e.type === type);

function project(events: FactoryEvent[]) {
  const projection = createProjection({ owner });
  for (const e of events) projection.apply(e);
  return projection;
}

describe("run.created.limits", () => {
  it("records the budgets the run started with, and the server shows them", async () => {
    const t = await setup();
    const runId = await t.submit();
    await t.drain();
    const created = ofType(await t.events(runId), "run.created")[0]?.payload;
    // The built-in template's defaults.
    expect(created?.limits).toEqual({ max_cost_usd: 15, max_minutes: 60, max_gate_retries: 2 });
    expect((await t.view(runId)).limits).toEqual(created?.limits);
    expect(project(await t.events()).getRun(runId)?.limits).toEqual({
      maxCostUsd: 15,
      maxMinutes: 60,
      maxGateRetries: 2,
    });
  });
});

describe("approval.decided.comments", () => {
  it("records line comments apart from the comment; the next plan attempt reads both", async () => {
    const t = await setup({ triage: { risk: "medium" } });
    const runId = await t.submit();
    await t.drain();
    const v = await t.view(runId);
    const approvalId = (v.current as { approvalId: string }).approvalId;
    const bindsTo = v.approvals[approvalId]?.bindsTo ?? [];
    // Over the catalog's limit: refused, nothing recorded.
    const many = Array.from({ length: 201 }, (_, i) => ({ text: `note ${i}`, line: i + 1 }));
    expect(
      await t.act(
        runId,
        { kind: "decide", approvalId, decision: "request_changes", bindsTo, comments: many },
        requester,
      ),
    ).toMatchObject({ ok: false, error: { code: "invalid_decision" } });
    // Line comments alone are reason enough to request changes.
    const decided = await t.act(
      runId,
      {
        kind: "decide",
        approvalId,
        decision: "request_changes",
        bindsTo,
        comment: "Close, but not yet.",
        comments: [
          { line: 3, quote: "Attempt 1 of plan.", text: "Say which parser." },
          { text: "  Add a test plan.  " },
        ],
      },
      requester,
    );
    expect(decided.ok).toBe(true);
    await t.drain();
    const payload = ofType(await t.events(runId), "approval.decided")[0]?.payload;
    expect(payload?.comment).toBe("Close, but not yet.");
    expect(payload?.comments).toEqual([
      { line: 3, quote: "Attempt 1 of plan.", text: "Say which parser." },
      { text: "Add a test plan." },
    ]);
    const plan = t.executor.requests.filter((r) => r.stage.id === "plan");
    expect(plan[1]?.feedback).toEqual({
      cause: "changes_requested",
      text: 'Close, but not yet.\nLine 3 ("Attempt 1 of plan."): Say which parser.\nAdd a test plan.',
    });
    const view = project(await t.events()).getRun(runId);
    const decision = view?.approvals?.find((a) => a.approvalId === approvalId)?.decisions[0];
    expect(decision).toMatchObject({
      decision: "request_changes",
      comment: "Close, but not yet.",
      comments: payload?.comments,
    });
    expect((await t.checkLog()).matches).toBe(true);
  });
});

describe("run.risk_classified.rule", () => {
  it("is triage when the triage agent's own tier set it, and stays so while nothing raises it", async () => {
    const t = await setup({ triage: { risk: "medium" } });
    const runId = await t.submit();
    await t.drain();
    await t.decide(runId, "approve", requester);
    await t.drain();
    const tiers = ofType(await t.events(runId), "run.risk_classified").map((e) => e.payload);
    expect(tiers).toEqual([
      { runId, tier: "medium", rule: "triage" },
      { runId, tier: "medium", previousTier: "medium", rule: "triage" },
    ]);
    expect((await t.view(runId)).risk).toEqual({ tier: "medium", rule: "triage" });
    expect((await t.checkLog()).matches).toBe(true);
  });
});

describe("transcripts", () => {
  it("records each attempt's transcript as the stage's evidence, which the server lists and serves", async () => {
    const t = await setup({ transcripts: true });
    const runId = await t.submit();
    await t.drain();
    const recorded = ofType(await t.events(runId), "artifact.recorded")
      .filter((e) => e.typeVersion === 1)
      .map((e) => e.payload.manifest)
      .filter((m) => m.type === "harness/transcript");
    expect(recorded.map((m) => `${m.producedBy.stage.id}#${m.producedBy.stage.attempt}`)).toEqual([
      "triage#1",
      "implement#1",
    ]);
    expect(recorded.every((m) => m.sensitivity === "restricted")).toBe(true);
    // Not one of the run's named artifacts.
    expect(Object.keys((await t.view(runId)).artifacts).sort()).toEqual(["change", "triage"]);
    const projection = project(await t.events());
    const detail = projection.getRun(runId);
    expect(detail?.transcripts).toEqual(
      recorded.map((m) => ({ stage: m.producedBy.stage, hash: m.hash })),
    );
    expect(detail?.artifacts?.map((a) => a.type)).not.toContain("harness/transcript");
    expect(projection.referencesBlob(recorded[0]?.hash as string)).toBe(true);
    expect((await t.blobs.get(recorded[0]?.hash as string))?.mediaType).toBe(
      "application/x-ndjson",
    );
  });
});

describe("the run's own events on the server", () => {
  it("include work_item.created, whose payload names no run", async () => {
    const t = await setup();
    const runId = await t.submit();
    await t.drain();
    const projection = project(await t.events());
    const detail = projection.getRun(runId);
    expect(detail?.events.slice(0, 2).map((e) => e.type)).toEqual([
      "work_item.created",
      "run.created",
    ]);
    // The SSE stream for one run reads the same list.
    expect(projection.eventsAfter(-1, 2, runId).map((e) => e.type)).toEqual([
      "work_item.created",
      "run.created",
    ]);
    expect(detail?.events.length).toBe((await t.events(runId)).length);
  });
});

describe("LedgerEntry.byStage", () => {
  it("sums each stage's spend over its attempts", async () => {
    const t = await setup({ gates: ["failed", "satisfied"] });
    const runId = await t.submit();
    await t.drain();
    await t.decide(runId, "approve", reviewer);
    await t.drain();
    const entry = projectLedger(await t.events()).find((e) => e.runId === runId);
    expect(validate("LedgerEntry", entry).ok).toBe(true);
    // The scripted executor spends 0.25 and 60 s per attempt; implement ran twice.
    expect(entry?.byStage).toEqual([
      { stage: "implement", usd: 0.5, activeMs: 120_000 },
      { stage: "triage", usd: 0.25, activeMs: 60_000 },
    ]);
  });
});

describe("an old log", () => {
  /**
   * The same run as logs before Wave 8 wrote it: the resume bundle as an `artifact.recorded` of
   * type `harness/resume` before the attempt's stage.completed, and no `resume` fields.
   */
  function asBeforeWave8(events: FactoryEvent[]): EventEnvelope[] {
    const out: EventEnvelope[] = [];
    for (const e of events) {
      if (
        (e.type === "stage.completed" || e.type === "run.input_requested") &&
        e.payload.resume !== undefined
      ) {
        const { resume, ...rest } = e.payload;
        if (e.type === "stage.completed")
          out.push({
            ...e,
            id: `old:${out.length + 1}` as EventEnvelope["id"],
            type: "artifact.recorded",
            payload: {
              manifest: {
                hash: resume,
                name: "session",
                type: "harness/resume",
                schemaVersion: 1,
                producedBy: { runId: rest.runId, stage: rest.stage },
                derivedFrom: [],
                sizeBytes: 0,
                sensitivity: "restricted",
                mediaType: "application/json",
                createdAt: e.occurredAt,
              },
            },
          });
        out.push({ ...e, payload: rest });
      } else out.push(e);
    }
    return out;
  }

  it("with harness/resume artifacts still folds to the same sessions, and isn't listed", async () => {
    const t = await setup({
      agents: { triage: [{ question: "Which parser, the JSON one or the YAML one?" }] },
    });
    const runId = await t.submit();
    await t.drain();
    const v = await t.view(runId);
    const questionId = (v.current as { questionId: string }).questionId;
    await t.act(runId, { kind: "answer", questionId, text: "The JSON one." }, requester);
    await t.drain();
    const now = await t.events(runId);
    const old = asBeforeWave8(now);
    expect(
      old.filter((e) => e.type === "artifact.recorded" && e.typeVersion === 1).length,
    ).toBeGreaterThan(
      now.filter((e) => e.type === "artifact.recorded" && e.typeVersion === 1).length,
    );
    for (const e of old) expect(validate("Event", e).ok, e.type).toBe(true);
    const fromOld = foldLog(old).get(runId);
    const fromNew = foldLog(now).get(runId);
    expect(fromOld?.sessions).toEqual(fromNew?.sessions);
    expect(Object.keys(fromOld?.sessions ?? {}).sort()).toEqual(["implement", "triage"]);
    expect(fromOld?.artifacts).toEqual(fromNew?.artifacts);
    expect(fromOld?.status).toBe(fromNew?.status);
    // The server neither lists the bundle nor serves it.
    const projection = createProjection({ owner });
    for (const e of old) projection.apply(e as FactoryEvent);
    const detail = projection.getRun(runId);
    expect(detail?.artifacts?.map((a) => a.name)).not.toContain("session");
    expect(projection.referencesBlob(fromOld?.sessions.triage as string)).toBe(false);
  });
});
