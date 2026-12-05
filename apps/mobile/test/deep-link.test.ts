import { describe, expect, it } from "vitest";
import { createPendingNavigation, resolveMobileNavigation } from "../src/model/deep-link.ts";

const origin = "https://factory.example";
const workspaceUrl = "dev.agentrail.factory://workspaces/ws-team/runs/r_demo";
const push = {
  v: 1,
  workspaceId: "ws-team",
  runId: "r_demo",
  approvalId: "a_review",
  kind: "approval",
};

describe("mobile navigation", () => {
  it("resolves custom-scheme and trusted HTTPS run links", () => {
    for (const url of [workspaceUrl, `${origin}/workspaces/ws-team/runs/r_demo`]) {
      expect(resolveMobileNavigation({ url }, origin)).toEqual({
        workspaceId: "ws-team",
        runId: "r_demo",
      });
    }
    for (const url of ["dev.agentrail.factory://runs/r_demo", `${origin}/runs/r_demo`]) {
      expect(resolveMobileNavigation({ url }, origin)).toEqual({ runId: "r_demo" });
    }
  });

  for (const url of [
    "dev.agentrail.factory:///runs/r_demo",
    "dev.agentrail.factory://RUNS/r_demo",
    "https://viewer@factory.example/runs/r_demo",
    "https://factory.example:8443/runs/r_demo",
    `${origin}/workspaces/ws%2Fteam/runs/r_demo`,
    `${origin}/workspaces/../runs/r_demo`,
    `${origin}/web/workspaces/ws-team/runs/r_demo`,
    "https://other.example/runs/r_demo",
  ]) {
    it(`rejects ${url}`, () => {
      expect(resolveMobileNavigation({ url }, origin)).toBeUndefined();
    });
  }

  it("extracts the opaque push destination from objects and Android JSON strings", () => {
    expect(resolveMobileNavigation({ push }, origin)).toEqual({
      workspaceId: "ws-team",
      runId: "r_demo",
      approvalId: "a_review",
    });
    expect(resolveMobileNavigation({ push: JSON.stringify(push) }, origin)).toEqual({
      workspaceId: "ws-team",
      runId: "r_demo",
      approvalId: "a_review",
    });
    expect(resolveMobileNavigation({ push: { ...push, title: "extra" } }, origin)).toBeUndefined();
    expect(resolveMobileNavigation({ push: "not-json" }, origin)).toBeUndefined();
    expect(
      resolveMobileNavigation(
        { push: JSON.stringify({ ...push, workspaceId: "w".repeat(1100) }) },
        origin,
      ),
    ).toBeUndefined();
  });

  it("retains a destination during sign-in and consumes it once membership is available", () => {
    const pending = createPendingNavigation(origin);
    expect(pending.deferNavigation({ url: workspaceUrl })).toBe(true);
    expect(pending.consumeDeferredNavigation(null)).toBeUndefined();
    expect(pending.consumeDeferredNavigation([{ id: "ws-team" }])).toEqual({
      workspaceId: "ws-team",
      runId: "r_demo",
    });
    expect(pending.consumeDeferredNavigation([{ id: "ws-team" }])).toBeUndefined();
  });

  it("rejects and discards a push targeting a workspace outside the signed-in account", () => {
    const pending = createPendingNavigation(origin);
    pending.deferNavigation({ push });
    expect(pending.consumeDeferredNavigation([{ id: "ws-other" }])).toBeUndefined();
    expect(pending.consumeDeferredNavigation([{ id: "ws-team" }])).toBeUndefined();
  });

  it("clears pending navigation on cancel or logout", () => {
    const pending = createPendingNavigation(origin);
    pending.deferNavigation({ push });
    pending.clear();
    expect(pending.consumeDeferredNavigation([{ id: "ws-team" }])).toBeUndefined();
  });
});
