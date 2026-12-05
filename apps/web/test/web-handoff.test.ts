import { describe, expect, it } from "vitest";
import { parseWebRunHandoff, resolveWebRunHandoff } from "../src/hosted/handoff.ts";

describe("web run handoff", () => {
  it("parses workspace-specific and active-workspace links", () => {
    const scoped = { workspaceId: "ws-1", runId: "r_abc" };
    expect(parseWebRunHandoff("/web/workspaces/ws-1/runs/r_abc")).toEqual(scoped);
    expect(parseWebRunHandoff("/workspaces/ws-1/runs/r_abc")).toEqual(scoped);
    expect(parseWebRunHandoff("/web/runs/r_abc")).toEqual({ runId: "r_abc" });
    expect(
      parseWebRunHandoff(`/web/workspaces/${"_".repeat(128)}/runs/r_${"A".repeat(40)}`),
    ).toEqual({ workspaceId: "_".repeat(128), runId: `r_${"A".repeat(40)}` });
  });

  it.each([
    "/runs/r_abc",
    "/web/workspaces/../runs/r_abc",
    "/web/workspaces/ws%2F1/runs/r_abc",
    "/web/workspaces/ws-1/runs/r_a%2Fb",
    "/web/workspaces/ws-1/runs/r_abc/extra",
    "/web/runs/r_abc/",
    "/web/runs/r_abc?next=//example.com",
    "/web/runs/r_abc#fragment",
    "/web/runs/r_abc\n",
    "//web/runs/r_abc",
    "/web/runs/abc",
    "/web/runs/r_",
    "/web/runs/r_a-b",
    `/web/runs/r_${"a".repeat(41)}`,
    `/web/workspaces/${"w".repeat(129)}/runs/r_abc`,
  ])("rejects invalid paths: %s", (path) => {
    expect(parseWebRunHandoff(path)).toBeUndefined();
  });

  it("requires membership before navigating or switching to a named workspace", () => {
    const target = { workspaceId: "ws-1", runId: "r_abc" };
    expect(resolveWebRunHandoff(target, [{ id: "ws-2" }], "ws-2")).toEqual({
      status: "workspace_unavailable",
    });
    expect(resolveWebRunHandoff(target, [], "ws-1")).toEqual({ status: "workspace_unavailable" });
    expect(resolveWebRunHandoff(target, [{ id: "ws-1" }], "ws-2")).toEqual({
      status: "ready",
      path: "/runs/r_abc",
      workspaceToSelect: "ws-1",
    });
    expect(resolveWebRunHandoff(target, [{ id: "ws-1" }], "ws-1")).toEqual({
      status: "ready",
      path: "/runs/r_abc",
    });
    expect(resolveWebRunHandoff({ runId: "r_abc" }, [{ id: "ws-1" }], "ws-1")).toEqual({
      status: "ready",
      path: "/runs/r_abc",
    });
  });
});
