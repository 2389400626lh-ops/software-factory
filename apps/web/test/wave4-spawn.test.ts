/**
 * Wave 4 (P2-43), spawn: a parent lists the children its spawn stage planned (`spawn.planned`,
 * `childRunIds`) with where each stands and what it waits on; a child names its parent, and while
 * it is `waiting_on_dependency` it offers no retry or guidance (it starts on its own when the
 * change it depends on merges), only cancel.
 */
import { createElement } from "react";
import { describe, expect, it } from "vitest";
import { SpawnedChildren, SpawnedFrom, withStates } from "../src/components/agent/Spawned.tsx";
import { toRunDetail } from "../src/data/contract-map.ts";
import { OWNER } from "../src/data/demo/scenarios.ts";
import { SPAWN_RUN } from "../src/data/demo/wave4.ts";
import { createFixtureClient } from "../src/data/fixture-client.ts";
import { blockedActions, noRetryReason } from "../src/model/phase.ts";
import { manualScheduler } from "./helpers.ts";
import { renderWithin, textOf } from "./wave4-render.ts";
import { wave4State } from "./wave4-world.ts";

const state = wave4State({ kind: "user", id: "u_avery", mode: "team", roles: ["admin"] });
const detail = (id: string) => {
  const d = state.agent?.detail(id, OWNER);
  if (!d) throw new Error(`no ${id}`);
  return toRunDetail(d);
};

describe("a spawn parent and its children", () => {
  it("lists the children planned, in order, with their dependencies", () => {
    const parent = detail(SPAWN_RUN);
    expect(parent.childRunIds).toEqual(["r_a25", "r_a26", "r_a27"]);
    expect(parent.spawned?.map((c) => `${c.task}<-${c.dependsOn.join("+")}`)).toEqual([
      "api<-",
      "ui<-api",
      "docs<-ui",
    ]);
  });

  it("a child waiting on its dependency offers only cancel, and says why", () => {
    const child = detail("r_a26");
    expect(child.parentRunId).toBe(SPAWN_RUN);
    expect(child.blocked).toMatchObject({ reason: "waiting_on_dependency", dependsOn: "w_a25" });
    const all = new Set(["retry", "guide", "cancel", "waive"]);
    expect(blockedActions(child, all).map((a) => a.id)).toEqual(["cancel"]);
    expect(noRetryReason(child)).toContain("starts on its own");
  });

  it("renders each child with its state and what it waits for", async () => {
    const client = createFixtureClient({ team: true, scheduler: manualScheduler() });
    const parent = await client.getRun(SPAWN_RUN);
    const runs = await client.listRuns();
    const kids = withStates(parent?.spawned ?? [], runs);
    expect(kids.map((k) => k.state)).toEqual(["running", "blocked", "blocked"]);
    const html = await renderWithin(client, () => createElement(SpawnedChildren, { runs: kids }));
    for (const id of ["r_a25", "r_a26", "r_a27"]) expect(html).toContain(`data-child="${id}"`);
    expect(html).toContain('href="/runs/r_a26"');
    expect(textOf(html)).toContain("waits for “Onboarding checklist: the API” to merge");
  });

  it("a child names its parent and the run it waits for", async () => {
    const client = createFixtureClient({ team: true, scheduler: manualScheduler() });
    const runs = await client.listRuns();
    const api = runs.find((r) => r.id === "r_a25");
    const html = await renderWithin(client, () =>
      createElement(SpawnedFrom, { parentRunId: SPAWN_RUN, waitingOn: api }),
    );
    expect(html).toContain(`data-spawned-by="${SPAWN_RUN}"`);
    expect(html).toContain('data-waiting-on="r_a25"');
    expect(textOf(html)).toContain("Nobody needs to act");
  });
});
