/**
 * Wave 4 (P2-43), the team policy screen (ADR-0019 §2): read by everyone, edited by admins only;
 * a save on a replaced version is refused `stale_policy` and saves nothing, and the editor then
 * shows the current version and names it on the next save; an invalid policy lists each problem.
 * Also: the nav's Team policy and Budgets entries are team mode's.
 */
import type { TeamPolicy } from "@agentrail/contracts";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { PolicyEditor, PolicyRead } from "../src/components/team/TeamPolicyView.tsx";
import { DEMO_POLICY } from "../src/data/demo/wave4-team.ts";
import { createFixtureClient } from "../src/data/fixture-client.ts";
import { AGENT_CAPABILITIES } from "../src/data/http-client.ts";
import { actionsOf, type Viewer } from "../src/model/access.ts";
import { afterSave, type PolicyGate } from "../src/model/team-policy.ts";
import { TeamPolicyScreen } from "../src/screens/TeamPolicyScreen.tsx";
import { navItems } from "../src/shell/nav.ts";
import { manualScheduler } from "./helpers.ts";
import { renderWithin, textOf } from "./wave4-render.ts";
import { meAs, world } from "./wave4-world.ts";

const current = {
  version: 3,
  policy: DEMO_POLICY,
  setBy: { kind: "user" as const, id: "u_avery", displayName: "Avery Lin" },
};

describe("reading the team policy", () => {
  it("says the version, who set it, and each part in plain words", () => {
    const html = renderToStaticMarkup(createElement(PolicyRead, { current }));
    expect(html).toContain('data-policy-version="3"');
    const text = textOf(html);
    expect(text).toContain("Version 3, set by Avery Lin");
    expect(text).toContain("Never approved automatically");
    expect(text).toContain("Harnesses: claude-code, codex");
    expect(text).toContain("$2000.00 a month, across every run");
  });

  it("before the first version, says there is none", () => {
    const html = renderToStaticMarkup(createElement(PolicyRead, { current: { version: 0 } }));
    expect(textOf(html)).toContain("No policy set yet");
  });

  it("the admin's editor names the version read", () => {
    const html = renderToStaticMarkup(
      createElement(PolicyEditor, {
        current,
        onSave: async () => ({ ok: true as const, value: current }),
      }),
    );
    expect(html).toContain('data-expect="3"');
    expect(html).toContain('data-save-policy="3"');
    expect(textOf(html)).toContain("Save as version 4");
  });

  it("solo mode has none, and says so", async () => {
    const client = createFixtureClient({ scheduler: manualScheduler() });
    const html = await renderWithin(client, () => createElement(TeamPolicyScreen));
    expect(textOf(html)).toContain("Solo mode has no team policy");
  });
});

describe("saving: stale_policy and invalid_policy, over the fake server", () => {
  it("a save on a replaced version saves nothing, shows the current one, then names it", async () => {
    const w = world(meAs("u_avery"));
    let gate: PolicyGate = { state: "ready", expect: 3 };
    // Another admin sets version 4 while this one edits
    w.state.team?.policy?.simulateSet({ kind: "user", id: "u_jun", displayName: "Jun Kato" });
    const mine: TeamPolicy = structuredClone(DEMO_POLICY);
    mine.spec.budgets = { monthly: { max_cost_usd: 2500 } };
    const first = afterSave(
      gate,
      await w.client.putTeamPolicy({ policy: mine, expect: gate.expect }),
    );
    expect(first.gate).toMatchObject({ state: "over", expect: 4, current: { version: 4 } });
    expect(first.error).toContain("someone set version 4 by Jun Kato");
    // Nothing was saved: the server still has Jun's version 4
    expect(w.state.team?.policy?.get()).toMatchObject({ version: 4, setBy: { id: "u_jun" } });
    gate = first.gate;
    const second = afterSave(
      gate,
      await w.client.putTeamPolicy({ policy: mine, expect: gate.expect }),
    );
    expect(second).toEqual({ gate: { state: "ready", expect: 5 }, problems: [] });
    expect(w.state.team?.policy?.get().policy?.spec.budgets?.monthly?.max_cost_usd).toBe(2500);
  });

  it("an invalid policy keeps the version and lists each problem", async () => {
    const w = world(meAs("u_avery"));
    const gate: PolicyGate = { state: "ready", expect: 3 };
    const bad: TeamPolicy = {
      ...DEMO_POLICY,
      spec: { floors: { gates: [{ kind: "llm_judge", enforcement: "hard_mandatory" }] } },
    };
    const r = afterSave(gate, await w.client.putTeamPolicy({ policy: bad, expect: 3 }));
    expect(r.gate).toBe(gate);
    expect(r.problems).toEqual([
      {
        pointer: "/spec/floors/gates/0/enforcement",
        message: expect.stringContaining("llm_judge"),
      },
    ]);
  });
});

describe("the nav's Wave 4 entries", () => {
  const team = (roles: Viewer["roles"]): Viewer => ({
    mode: "team",
    id: "x",
    roles,
    can: actionsOf(roles),
  });

  it("every team member gets Team policy and Budgets; solo mode doesn't", () => {
    const paths = (v: Viewer) => navItems(AGENT_CAPABILITIES, v).map((n) => n.to);
    expect(paths(team(["viewer"]))).toEqual(expect.arrayContaining(["/policy", "/budgets"]));
    const solo = paths({ mode: "solo", id: "o", roles: [] });
    expect(solo).not.toContain("/policy");
    expect(solo).not.toContain("/budgets");
  });
});
