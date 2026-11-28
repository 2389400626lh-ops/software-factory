/**
 * Wave 4 fields of `RunSummary` the server's projection folds from the log (P2-49, from P2-R3):
 *
 * - `blocked.budget`: a run refused at admission names the spend window it didn't fit (H2), in its
 *   summary and its Inbox item, so the Budgets screen and "Start over budget" show it;
 * - `childRunIds`: a spawning parent lists the children it created, in the order they were
 *   created, and a replay of the same log lists the same (M5);
 * - `blocked.paths`: where a conflict is, beside `conflictsWith` for a path reservation's
 *   conflict, alone for a fanout's merge (P2-49, item 7).
 *
 * Events are synthetic, each checked against the catalog's schema, in the shapes the engine writes
 * them (decide.ts's `refuseAdmission`, spawn.ts's plan and the coordinator's child runs).
 */
import { type BudgetBlock, type FactoryEvent, validate } from "@agentrail/contracts";
import { describe, expect, it } from "vitest";
import { type CatalogFact, createProjection, toEvents } from "../src/index.ts";

const OWNER = "tester";
const START = Date.parse("2026-11-27T09:00:00.000Z");
const hash = (c: string) => `sha256:${c.repeat(64)}`;
const intake = { kind: "system", component: "intake" } as const;
const coordinator = { kind: "system", component: "coordinator" } as const;
const scheduler = { kind: "system", component: "scheduler" } as const;
const requester = { kind: "user", id: OWNER } as const;

function checked(events: FactoryEvent[]): FactoryEvent[] {
  for (const e of events) {
    const r = validate("Event", e);
    expect(r.ok ? [] : r.errors.map((x) => `${e.type} ${x.pointer} ${x.message}`)).toEqual([]);
  }
  return events;
}

function fold(events: readonly FactoryEvent[]) {
  const projection = createProjection({ owner: requester });
  for (const e of events) projection.apply(e);
  return projection;
}

/** A work item and its run, created at `at`; a child names its parent run. */
function created(runId: string, at: number, parentRunId?: string): CatalogFact[] {
  const workItemId = `w_${runId.slice(2)}`;
  return [
    {
      at,
      stream: `work_item:${workItemId}`,
      actor: intake,
      type: "work_item.created",
      typeVersion: 1,
      payload: {
        workItem: {
          id: workItemId,
          title: `Work of ${runId}`,
          source: { type: "github.issue_labeled", externalId: workItemId },
          requester,
          domain: "software",
          repo: "acme/app",
          labels: [],
          createdAt: new Date(at).toISOString(),
        },
      },
    } as CatalogFact,
    {
      at: at + 1,
      stream: `run:${runId}`,
      actor: coordinator,
      type: "run.created",
      typeVersion: 1,
      payload: {
        runId,
        workItemId,
        template: { name: "acme.task", version: 1, digest: hash("a") },
        configDigest: hash("b"),
        initiator: requester,
        ...(parentRunId ? { parentRunId } : {}),
      },
    } as CatalogFact,
  ];
}

const BUDGET: BudgetBlock = {
  scope: { kind: "workflow", name: "acme.task" },
  window: "daily",
  limitUsd: 50,
  spentUsd: 48.5,
  reservedUsd: 1,
  expectedUsd: 2.25,
  endsAt: "2026-11-28T00:00:00.000Z",
};

describe("blocked.budget (P2-R3 H2)", () => {
  it("is in a run refused at admission's summary and its Inbox item", () => {
    const events = checked(
      toEvents([
        ...created("r_refused", START),
        {
          at: START + 2,
          stream: "run:r_refused",
          actor: scheduler,
          type: "run.status_changed",
          typeVersion: 1,
          payload: {
            runId: "r_refused",
            from: "queued",
            to: "blocked",
            reason: "budget_exceeded",
            detail: "The acme.task daily budget ($50.00) has $0.50 left; this run expects $2.25.",
            blocked: { budget: BUDGET },
            waiting: { owner: requester, deadline: "2026-11-28T00:00:00.000Z" },
          },
        } as CatalogFact,
      ]),
    );
    const projection = fold(events);
    const run = projection.listRuns().find((r) => r.id === "r_refused");
    expect(run?.blocked).toEqual({ reason: "budget_exceeded", budget: BUDGET });
    expect(validate("RunSummary", run).ok).toBe(true);
    const item = projection.inbox(requester).find((i) => i.kind === "blocked");
    expect(item).toMatchObject({ blocked: { reason: "budget_exceeded", budget: BUDGET } });
    expect(validate("InboxItem", item).ok).toBe(true);
    // A copy: changing what was read changes nothing in the projection.
    if (run?.blocked?.budget) (run.blocked.budget as { limitUsd: number }).limitUsd = 1;
    expect(projection.listRuns()[0]?.blocked?.budget?.limitUsd).toBe(50);
  });
});

describe("childRunIds (P2-R3 M5)", () => {
  const children = ["r_child2", "r_child1", "r_child3"];
  const log = () =>
    checked(
      toEvents([
        ...created("r_parent", START),
        ...created("r_other", START + 10),
        {
          at: START + 20,
          stream: "run:r_parent",
          actor: scheduler,
          type: "spawn.planned",
          typeVersion: 1,
          payload: {
            runId: "r_parent",
            stage: { id: "fan", attempt: 1 },
            template: "acme.task@1",
            children: children.map((runId, i) => ({
              task: `t${i + 1}`,
              title: `Task ${i + 1}`,
              workItemId: `w_${runId.slice(2)}`,
              runId,
              dependsOn: [],
            })),
          },
        } as CatalogFact,
        // Created one by one, in the plan's order; the same child's run.created again is a no-op.
        ...created("r_child2", START + 30, "r_parent"),
        ...created("r_child1", START + 40, "r_parent"),
        ...created("r_child1", START + 45, "r_parent"),
        ...created("r_child3", START + 50, "r_parent"),
      ]),
    );

  it("lists a spawning parent's children in the order they were created, and nobody else's", () => {
    const projection = fold(log());
    const runs = projection.listRuns();
    const parent = runs.find((r) => r.id === "r_parent");
    expect(parent?.childRunIds).toEqual(children);
    expect(validate("RunSummary", parent).ok).toBe(true);
    for (const id of children)
      expect(runs.find((r) => r.id === id)).toMatchObject({ parentRunId: "r_parent" });
    expect(runs.find((r) => r.id === "r_other")).not.toHaveProperty("childRunIds");
    for (const id of children)
      expect(runs.find((r) => r.id === id)).not.toHaveProperty("childRunIds");
  });

  it("lists the same children after a replay, and only those created so far mid-log", () => {
    const events = log();
    expect(
      fold(events)
        .listRuns()
        .find((r) => r.id === "r_parent")?.childRunIds,
    ).toEqual(children);
    // Before the last child is created, it isn't listed: a listed child is always a run.
    const before = events.filter(
      (e) => !(e.stream === "run:r_child3" || e.stream === "work_item:w_child3"),
    );
    expect(
      fold(before)
        .listRuns()
        .find((r) => r.id === "r_parent")?.childRunIds,
    ).toEqual(["r_child2", "r_child1"]);
  });
});

describe("blocked.paths (P2-49, item 7)", () => {
  const blockedBy = (runId: string, blocked: Record<string, unknown>) =>
    checked(
      toEvents([
        ...created(runId, START),
        {
          at: START + 2,
          stream: `run:${runId}`,
          actor: scheduler,
          type: "run.status_changed",
          typeVersion: 1,
          payload: {
            runId,
            from: "running",
            to: "blocked",
            reason: "conflict",
            detail: "Another run's branch holds web/**.",
            stage: { id: "generate", attempt: 1 },
            blocked,
            waiting: { owner: requester, deadline: "2026-12-04T09:00:00.000Z" },
          },
        } as CatalogFact,
      ]),
    );

  it("names the paths beside the run in the way, for a path reservation's conflict", () => {
    const projection = fold(blockedBy("r_second", { paths: ["web/**"], conflictsWith: "r_first" }));
    const run = projection.listRuns()[0];
    expect(run?.blocked).toEqual({
      reason: "conflict",
      conflictsWith: "r_first",
      paths: ["web/**"],
    });
    expect(validate("RunSummary", run).ok).toBe(true);
    const item = projection.inbox(requester).find((i) => i.kind === "blocked");
    expect(item).toMatchObject({ blocked: { paths: ["web/**"], conflictsWith: "r_first" } });
    expect(validate("InboxItem", item).ok).toBe(true);
  });

  it("names Git's files alone, for a fanout's merge", () => {
    const paths = ["current/theme.txt", "legacy/theme.txt"];
    const run = fold(blockedBy("r_merge", { paths })).listRuns()[0];
    expect(run?.blocked).toEqual({ reason: "conflict", paths });
    expect(validate("RunSummary", run).ok).toBe(true);
  });
});
