/**
 * Wave 4 (P2-43), budgets (ADR-0019 §6): `blocked.budget` read from the run and the Inbox, and
 * "Start over budget" shown only to the refusing window's owner (an admin for a group's or the
 * team's window, a maintainer for a workflow's or the repository's), sending `retry` with
 * `overBudget` and its reason.
 */
import type { BudgetBlock, Role } from "@agentrail/contracts";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { OverBudget } from "../src/components/agent/OverBudget.tsx";
import { isBudgetBlock, toInboxItem, toRunDetail } from "../src/data/contract-map.ts";
import { OWNER } from "../src/data/demo/scenarios.ts";
import { BUDGET_RUN, budgetBlock } from "../src/data/demo/wave4.ts";
import { actionsOf, type Viewer } from "../src/model/access.ts";
import { blockedActions } from "../src/model/phase.ts";
import { NOW } from "./helpers.ts";
import { textOf } from "./wave4-render.ts";
import { wave4State } from "./wave4-world.ts";

const as = (roles: Role[]): Viewer => ({ mode: "team", id: "x", roles, can: actionsOf(roles) });
const SOLO: Viewer = { mode: "solo", id: "owner", roles: [] };

const render = (block: BudgetBlock, viewer: Viewer, onStart = vi.fn(async () => true)) =>
  renderToStaticMarkup(
    createElement(OverBudget, {
      block,
      viewer,
      node: undefined,
      now: NOW,
      groups: new Map([["demo/web", "Web"]]),
      onStart,
    }),
  );

describe("blocked.budget, from the run and the Inbox", () => {
  const state = wave4State({ kind: "user", id: "u_avery", mode: "team", roles: ["admin"] });
  const detail = () => {
    const d = state.agent?.detail(BUDGET_RUN, OWNER);
    if (!d) throw new Error("no budget run");
    return d;
  };

  it("the run carries the window it didn't fit", () => {
    const run = toRunDetail(detail());
    expect(run.blocked).toMatchObject({
      reason: "budget_exceeded",
      budget: { scope: { kind: "group", id: "demo/web" }, window: "monthly", expectedUsd: 4.4 },
    });
    const offered = blockedActions(run, new Set(["retry", "guide", "cancel"]));
    expect(offered[0]?.hint).toContain("if its window has room now");
    // No agent has started: nobody to guide
    expect(offered.map((a) => a.id)).toEqual(["retry", "cancel"]);
  });

  it("so does its Inbox row", () => {
    const row = state.agent?.inbox(OWNER).find((i) => i.run.id === BUDGET_RUN);
    if (!row) throw new Error("no Inbox row");
    expect(toInboxItem(row).blocked?.budget?.limitUsd).toBe(600);
  });

  it("a block that doesn't read as one is dropped, never guessed", () => {
    expect(isBudgetBlock(budgetBlock(NOW))).toBe(true);
    expect(isBudgetBlock({ ...budgetBlock(NOW), scope: { kind: "planet" } })).toBe(false);
    expect(isBudgetBlock({ ...budgetBlock(NOW), limitUsd: "600" })).toBe(false);
    const d = detail();
    const odd = {
      ...d,
      run: { ...d.run, blocked: { reason: "budget_exceeded", budget: { scope: {} } } },
    };
    expect(toRunDetail(odd as never).blocked?.budget).toBeUndefined();
  });
});

describe("Start over budget: the refusing window's owner only", () => {
  const group = budgetBlock(NOW);
  const repo: BudgetBlock = { ...group, scope: { kind: "factory" } };
  const team: BudgetBlock = { ...group, scope: { kind: "team" } };
  const workflow: BudgetBlock = { ...group, scope: { kind: "workflow", name: "dev.docs" } };

  it("shows the window's numbers to everyone, and its sentence only where asked", () => {
    expect(textOf(render(group, as(["viewer"])))).not.toContain("doesn't fit");
    const html = renderToStaticMarkup(
      createElement(OverBudget, {
        block: group,
        viewer: as(["viewer"]),
        node: undefined,
        now: NOW,
        sentence: true,
        groups: new Map([["demo/web", "Web"]]),
        onStart: async () => true,
      }),
    );
    expect(textOf(html)).toContain("so this run's estimate of $4.40 doesn't fit");
    expect(html).toContain("data-budget-block");
    expect(textOf(html)).toContain("the group Web (demo/web), monthly");
    expect(textOf(html)).toContain("$588.40 · $9.20 ($2.40 left)");
    expect(textOf(html)).toContain("This run needs $4.40");
  });

  it("offers it to an admin for a group's or the team's window, and to nobody else", () => {
    for (const block of [group, team]) {
      expect(render(block, as(["admin"]))).toContain("data-start-over-budget");
      expect(render(block, SOLO)).toContain("data-start-over-budget");
      for (const roles of [["maintainer"], ["requester"], ["approver"], ["viewer"]] as Role[][]) {
        const html = render(block, as(roles));
        expect(html).not.toContain("data-start-over-budget");
        expect(textOf(html)).toContain("Only an admin can start a run past");
      }
    }
  });

  it("offers it to a maintainer (and an admin) for a workflow's or the repository's window", () => {
    for (const block of [repo, workflow]) {
      expect(render(block, as(["maintainer"]))).toContain("data-start-over-budget");
      expect(render(block, as(["admin"]))).toContain("data-start-over-budget");
      const html = render(block, as(["requester"]));
      expect(html).not.toContain("data-start-over-budget");
      expect(textOf(html)).toContain("Only a maintainer");
    }
  });

  it("isn't offered on a read replica, which takes no action", () => {
    const html = renderToStaticMarkup(
      createElement(OverBudget, {
        block: group,
        viewer: as(["admin"]),
        node: { id: "r", role: "replica", epoch: 1 },
        now: NOW,
        onStart: async () => true,
      }),
    );
    expect(html).not.toContain("data-start-over-budget");
    expect(textOf(html)).toContain("read-only replica");
  });
});
