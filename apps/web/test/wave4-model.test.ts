/**
 * Wave 4 (P2-43), the pure models: the live session's lines (repeats dropped, gaps said, "ended"
 * when the attempt ends), who may guide live, whose window a budget is and who may start a run
 * over it, the team policy in words and as edited, spawned children, the findings report's window,
 * and Insights by group (each entry counts once per group it names).
 */
import type {
  BudgetBlock,
  FactoryEvent,
  LedgerEntry,
  Role,
  SessionEvent,
} from "@agentrail/contracts";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { DEMO_POLICY, demoBudgets, demoFindings } from "../src/data/demo/wave4-team.ts";
import { AGENT_CAPABILITIES } from "../src/data/http-client.ts";
import { actionsOf, narrow, type Viewer } from "../src/model/access.ts";
import {
  budgetSentence,
  mayStartOverBudget,
  overBudgetProblem,
  scopeOwner,
  windowRows,
} from "../src/model/budgets.ts";
import { findingsCount, newestReport, windowText } from "../src/model/findings.ts";
import { entriesInGroups } from "../src/model/insights.ts";
import {
  addSessionEvent,
  emptySessionLog,
  GUIDANCE_MAX,
  guidanceProblem,
  liveGuidance,
  runningAttempts,
  safePreviewUrl,
  sessionState,
} from "../src/model/session.ts";
import { dependsText, spawnedChildren } from "../src/model/spawn.ts";
import {
  afterStale,
  mayEditPolicy,
  parsePolicy,
  policySections,
  policyText,
} from "../src/model/team-policy.ts";
import type { RunDetail, StageRun } from "../src/model/types.ts";
import { NOW } from "./helpers.ts";

const teamViewer = (id: string, roles: Role[]): Viewer => ({
  mode: "team",
  id,
  roles,
  can: actionsOf(roles),
});
const SOLO: Viewer = { mode: "solo", id: "owner", roles: [] };

const ev = (seq: number, event: SessionEvent["event"], leaseId = "L1"): SessionEvent => ({
  runId: "r_1",
  stage: { id: "implement", attempt: 1 },
  leaseId,
  seq,
  at: "2026-11-24T15:00:00.000Z",
  event,
});

/* ------------------------------------------------------------------ the session's lines */

describe("the live session's lines", () => {
  it("drops a repeat: a reconnect sends the coordinator's tail again", () => {
    let log = emptySessionLog();
    for (const n of [1, 2, 3])
      log = addSessionEvent(log, ev(n, { type: "file.changed", turn: 1, path: `f${n}` }));
    const again = addSessionEvent(log, ev(2, { type: "file.changed", turn: 1, path: "f2" }));
    expect(again).toBe(log);
    expect(log.lines.map((l) => l.text)).toEqual(["Changed f1", "Changed f2", "Changed f3"]);
  });

  it("says when events didn't arrive, from a jump in seq", () => {
    let log = addSessionEvent(emptySessionLog(), ev(1, { type: "turn.started", turn: 1 }));
    log = addSessionEvent(log, ev(5, { type: "file.changed", turn: 1, path: "a.ts" }));
    expect(log.missed).toBe(3);
    expect(log.lines.map((l) => l.kind)).toEqual(["turn", "gap", "file"]);
    expect(log.lines[1]?.text).toContain("3 events didn't arrive");
  });

  it("builds a message from its deltas, and a tool call from its start and end", () => {
    let log = emptySessionLog();
    log = addSessionEvent(
      log,
      ev(1, { type: "message.delta", turn: 1, messageId: "m", text: "Hel" }),
    );
    log = addSessionEvent(
      log,
      ev(2, { type: "message.delta", turn: 1, messageId: "m", text: "lo" }),
    );
    log = addSessionEvent(
      log,
      ev(3, { type: "tool.started", turn: 1, callId: "c", name: "Bash", input: { command: "ls" } }),
    );
    log = addSessionEvent(
      log,
      ev(4, { type: "tool.completed", turn: 1, callId: "c", status: "ok" }),
    );
    expect(log.lines.map((l) => [l.kind, l.text, l.status])).toEqual([
      ["text", "Hello", undefined],
      ["tool", "Bash: ls", "ok"],
    ]);
  });

  it("a new lease starts its own count: the next attempt's events aren't repeats", () => {
    let log = addSessionEvent(emptySessionLog(), ev(9, { type: "turn.started", turn: 1 }));
    log = addSessionEvent(log, ev(1, { type: "turn.started", turn: 1 }, "L2"));
    expect(log.lines).toHaveLength(2);
    expect(log.seen).toEqual({ L1: 9, L2: 1 });
  });

  it("keeps the newest lines within its limit", () => {
    let log = emptySessionLog();
    for (let n = 1; n <= 30; n++)
      log = addSessionEvent(log, ev(n, { type: "file.changed", turn: 1, path: `f${n}` }), 10);
    expect(log.lines).toHaveLength(10);
    expect(log.lines[0]?.text).toBe("Changed f21");
  });

  it("is ended when the run has no running attempt, whatever the stream says", () => {
    expect(sessionState(true, "live")).toBe("live");
    expect(sessionState(true, "reconnecting")).toBe("reconnecting");
    for (const s of ["live", "connecting", "reconnecting", "offline"] as const)
      expect(sessionState(false, s)).toBe("ended");
  });

  it("opens a preview only as an http(s) page", () => {
    expect(safePreviewUrl("https://mini-1.example.test:7400/")).toBe(
      "https://mini-1.example.test:7400/",
    );
    expect(safePreviewUrl("http://127.0.0.1:7400/")).toBe("http://127.0.0.1:7400/");
    for (const bad of ["javascript:alert(1)", "data:text/html,x", "file:///etc/passwd", "nope"])
      expect(safePreviewUrl(bad)).toBeUndefined();
  });
});

/* ------------------------------------------------------------------ live guidance */

describe("who may guide live (ADR-0020 §5: the run's steerers)", () => {
  const attempt: StageRun = {
    stageId: "implement",
    attempt: 1,
    kind: "agent",
    state: "running",
    startedAt: 0,
  };
  const run = (over: Partial<RunDetail> = {}) =>
    ({ state: "running", stageRuns: [attempt], ...over }) as RunDetail;
  const capsFor = (v: Viewer, requester = "u_marco") =>
    narrow(AGENT_CAPABILITIES, v, undefined, requester);

  it("the requester, a maintainer, an admin and the solo owner may; others may not", () => {
    const yes = [
      teamViewer("u_marco", ["requester"]),
      teamViewer("u_jun", ["maintainer"]),
      teamViewer("u_avery", ["admin"]),
      SOLO,
    ];
    for (const v of yes) expect(liveGuidance(run(), capsFor(v)).enabled).toBe(true);
    const no = [
      teamViewer("u_sam", ["viewer"]),
      // An approver as such doesn't steer (review guidance stays on the review)
      teamViewer("u_ana", ["approver"]),
      // A requester on someone else's run
      teamViewer("u_priya", ["requester", "approver"]),
    ];
    for (const v of no) {
      const g = liveGuidance(run(), capsFor(v));
      expect(g.enabled).toBe(false);
    }
  });

  it("needs an agent attempt running now: not a stalled or an ended one", () => {
    const owner = capsFor(SOLO);
    expect(liveGuidance(run({ state: "blocked" }), owner).enabled).toBe(false);
    expect(
      liveGuidance(run({ stageRuns: [{ ...attempt, leaseExpiredAt: 1 }] }), owner).enabled,
    ).toBe(false);
    expect(
      liveGuidance(run({ stageRuns: [{ ...attempt, state: "succeeded" }] }), owner).enabled,
    ).toBe(false);
  });

  it("joins a fanout's running branches, and guides all of them, as the coordinator does", () => {
    const owner = capsFor(SOLO);
    const branch = (b: string, over: Partial<StageRun> = {}): StageRun => ({
      ...attempt,
      branch: b,
      leaseId: `L_${b}`,
      ...over,
    });
    const both = run({ stageRuns: [branch("b1"), branch("b2")] });
    expect(runningAttempts(both).map((a) => a.branch)).toEqual(["b1", "b2"]);
    const g = liveGuidance(both, owner);
    expect(g.enabled && g.stages.map((a) => a.branch)).toEqual(["b1", "b2"]);
    // b2 ends: b1 is still joinable and still takes guidance.
    const survivor = run({ stageRuns: [branch("b1"), branch("b2", { state: "succeeded" })] });
    expect(runningAttempts(survivor).map((a) => a.leaseId)).toEqual(["L_b1"]);
    const after = liveGuidance(survivor, owner);
    expect(after.enabled && after.stages.map((a) => a.branch)).toEqual(["b1"]);
    expect(runningAttempts(run({ stageRuns: [branch("b1", { leaseExpiredAt: 1 })] }))).toEqual([]);
  });

  it("says each event's branch, and keeps a branch's lines when another ends", () => {
    const of = (seq: number, b: string, text: string): SessionEvent => ({
      ...ev(seq, { type: "message.completed", turn: 1, messageId: `m${seq}`, text }, `L_${b}`),
      stage: { id: "implement", attempt: 1, branch: b },
    });
    let log = addSessionEvent(emptySessionLog(), of(1, "b1", "one"));
    log = addSessionEvent(log, of(1, "b2", "two"));
    log = addSessionEvent(log, of(2, "b1", "three"));
    expect(log.lines.map((l) => [l.branch, l.text])).toEqual([
      ["b1", "one"],
      ["b2", "two"],
      ["b1", "three"],
    ]);
    expect(log.missed).toBe(0);
  });

  it("refuses an empty guidance and one over 4,000 characters", () => {
    expect(guidanceProblem("  ")).toBeDefined();
    expect(guidanceProblem("x".repeat(GUIDANCE_MAX))).toBeUndefined();
    expect(guidanceProblem("x".repeat(GUIDANCE_MAX + 1))).toContain("4,000");
  });
});

/* ------------------------------------------------------------------ budgets */

describe("budgets and who may start a run over one (ADR-0019 §6)", () => {
  const block = (scope: BudgetBlock["scope"]): BudgetBlock => ({
    scope,
    window: "monthly",
    limitUsd: 500,
    spentUsd: 480.1,
    reservedUsd: 15,
    expectedUsd: 8.2,
  });

  it("says why the run didn't fit, in the ADR's words", () => {
    expect(budgetSentence(block({ kind: "group", id: "platform" }))).toBe(
      "The group platform's monthly budget is $500.00: $480.10 is spent and open runs hold $15.00, so this run's estimate of $8.20 doesn't fit. An admin can raise the group's budget, or start the run over budget.",
    );
    expect(budgetSentence(block({ kind: "factory" }))).toContain(
      "A maintainer can raise the repository's budget",
    );
  });

  it("a group's or the team's window is the admins'; a workflow's or the repository's the maintainers'", () => {
    expect(scopeOwner({ kind: "group", id: "g" })).toBe("team_policy.manage");
    expect(scopeOwner({ kind: "team" })).toBe("team_policy.manage");
    expect(scopeOwner({ kind: "workflow", name: "w" })).toBe("runs.act_any");
    expect(scopeOwner({ kind: "factory" })).toBe("runs.act_any");
    const group = block({ kind: "group", id: "g" });
    const repo = block({ kind: "factory" });
    const admin = teamViewer("a", ["admin"]);
    const maint = teamViewer("m", ["maintainer"]);
    const req = teamViewer("r", ["requester"]);
    expect([admin, maint, req].map((v) => mayStartOverBudget(v, undefined, group))).toEqual([
      true,
      false,
      false,
    ]);
    expect([admin, maint, req].map((v) => mayStartOverBudget(v, undefined, repo))).toEqual([
      true,
      true,
      false,
    ]);
    expect(mayStartOverBudget(SOLO, undefined, group)).toBe(true);
    expect(mayStartOverBudget(admin, { id: "r", role: "replica", epoch: 1 }, group)).toBe(false);
  });

  it("an override needs a reason of at least 10 characters", () => {
    expect(overBudgetProblem("too short")).toBeDefined();
    expect(overBudgetProblem("Release blocker")).toBeUndefined();
  });

  it("lists the windows in admission's order, with how full each is", () => {
    const rows = windowRows(demoBudgets(NOW).windows, new Map([["demo/web", "Web"]]));
    expect(rows.map((r) => `${r.scope} ${r.window}`)).toEqual([
      "the workflow dev.issue-to-pr daily",
      "the group Web (demo/web) daily",
      "the group Web (demo/web) monthly",
      "the repository monthly",
      "the team monthly",
    ]);
    expect(rows[2]).toMatchObject({ state: "near", leftUsd: 2.4 });
    expect(rows[2]?.text).toBe("$588.40 spent · $9.20 held by 3 runs · $2.40 left of $600.00");
  });
});

/* ------------------------------------------------------------------ the team policy */

describe("the team policy in words and as edited", () => {
  it("admins edit it, on the coordinator; nobody in solo mode", () => {
    expect(mayEditPolicy(teamViewer("a", ["admin"]), undefined)).toBe(true);
    expect(mayEditPolicy(teamViewer("m", ["maintainer"]), undefined)).toBe(false);
    expect(mayEditPolicy(teamViewer("a", ["admin"]), { id: "r", role: "replica", epoch: 1 })).toBe(
      false,
    );
    expect(mayEditPolicy(SOLO, undefined)).toBe(false);
  });

  it("reads every part it sets, and nothing it doesn't", () => {
    const titles = policySections(DEMO_POLICY).map((s) => s.title);
    expect(titles).toEqual([
      "Floors",
      "Never approved automatically",
      "Only these are allowed",
      "Team budget",
    ]);
    expect(policySections({ ...DEMO_POLICY, spec: {} })).toEqual([]);
    expect(policySections(DEMO_POLICY)[0]?.lines[0]).toBe(
      "Every builtin.secret_scan gate is at least hard mandatory, and one must check every change that is applied",
    );
  });

  it("parses the editor's text, and says what is wrong before any request", () => {
    expect(parsePolicy(policyText(DEMO_POLICY))).toEqual({ ok: true, policy: DEMO_POLICY });
    expect(parsePolicy("{").ok).toBe(false);
    expect(parsePolicy("[]").ok).toBe(false);
    expect(
      parsePolicy('{"apiVersion":"factory/v1beta1","kind":"Workflow","spec":{}}'),
    ).toMatchObject({
      ok: false,
      error: expect.stringContaining("TeamPolicy"),
    });
    expect(parsePolicy('{"apiVersion":"factory/v1beta1","kind":"TeamPolicy"}').ok).toBe(false);
  });

  it("after stale_policy, the next save names the version now current", () => {
    const gate = afterStale({ version: 7, setBy: { kind: "user", id: "u_jun" } });
    expect(gate).toMatchObject({ state: "over", expect: 7 });
  });
});

/* ------------------------------------------------------------------ spawn and findings */

describe("spawned children and the findings report", () => {
  const planned = {
    type: "spawn.planned",
    payload: {
      runId: "r_p",
      stage: { id: "split", attempt: 1 },
      template: "dev.issue-to-pr",
      children: [
        { task: "api", title: "The API", workItemId: "w_1", runId: "r_1", dependsOn: [] },
        { task: "ui", title: "The page", workItemId: "w_2", runId: "r_2", dependsOn: ["api"] },
        {
          task: "docs",
          title: "The docs",
          workItemId: "w_3",
          runId: "r_3",
          dependsOn: ["api", "ui"],
        },
      ],
    },
  } as unknown as FactoryEvent;

  it("lists each child once, with its state and what it waits on", () => {
    const runs = new Map([
      ["r_1", { state: "running" as const, title: "The API" }],
      ["r_2", { state: "blocked" as const, title: "The page", statusDetail: "Waits" }],
    ]);
    const kids = spawnedChildren([planned, planned], runs, ["r_1", "r_9"]);
    expect(kids.map((k) => `${k.runId}:${k.state ?? "?"}`)).toEqual([
      "r_1:running",
      "r_2:blocked",
      "r_3:?",
      "r_9:?",
    ]);
    expect(dependsText(kids[0] as never, kids)).toBe("");
    expect(dependsText(kids[1] as never, kids)).toBe("waits for “The API” to merge");
    expect(dependsText(kids[2] as never, kids)).toBe("waits for “The API” and “The page” to merge");
  });

  it("names the report's window by its last day, and counts its findings", () => {
    expect(windowText({ from: "2026-11-17T00:00:00.000Z", to: "2026-11-24T00:00:00.000Z" })).toBe(
      "17 November to 23 November",
    );
    expect([0, 1, 4].map(findingsCount)).toEqual(["no findings", "1 finding", "4 findings"]);
    const [r] = demoFindings(true).reports;
    if (!r) throw new Error("no report");
    const older = {
      ...r,
      report: {
        ...r.report,
        window: { from: "2026-11-10T00:00:00.000Z", to: "2026-11-17T00:00:00.000Z" },
      },
    };
    expect(newestReport([older, r])).toBe(r);
    expect(newestReport([])).toBeUndefined();
  });
});

/* ------------------------------------------------------------------ Insights by group */

describe("Insights by group: the ledger cut by the groups each entry names", () => {
  const GROUPS = ["web", "sre", "data"];
  const entry = (i: number, groups: string[] | undefined) =>
    ({ id: `e${i}`, ...(groups ? { groups } : {}) }) as unknown as LedgerEntry;
  const arb = fc.array(
    fc.option(fc.uniqueArray(fc.constantFrom(...GROUPS), { maxLength: 3 }), { nil: undefined }),
    { maxLength: 40 },
  );

  it("each entry counts once in every group it names, and nowhere else", () => {
    fc.assert(
      fc.property(arb, (groupsOf) => {
        const entries = groupsOf.map((g, i) => entry(i, g));
        for (const g of GROUPS) {
          const kept = entriesInGroups(entries, [g]);
          expect(new Set(kept.map((e) => e.id)).size).toBe(kept.length);
          expect(kept.length).toBe(groupsOf.filter((x) => x?.includes(g)).length);
        }
        // Per-group totals add up to the memberships: an entry of two groups is in both
        const total = GROUPS.reduce((n, g) => n + entriesInGroups(entries, [g]).length, 0);
        expect(total).toBe(groupsOf.reduce((n, x) => n + (x?.length ?? 0), 0));
        // Several groups at once: each entry once, however many of them it names
        const any = entriesInGroups(entries, GROUPS);
        expect(any.length).toBe(groupsOf.filter((x) => (x?.length ?? 0) > 0).length);
        // No group asked: every entry, those without groups included
        expect(entriesInGroups(entries, []).length).toBe(entries.length);
      }),
    );
  });
});
