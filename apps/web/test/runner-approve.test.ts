import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { createHostedClient, type WorkspaceSummary } from "../src/hosted/client.ts";
import RunnerApproveScreen, {
  approveDevice,
  runnerApprovalCode,
} from "../src/hosted/RunnerApproveScreen.tsx";

const workspace: WorkspaceSummary = {
  id: "test-workspace",
  tenantId: "test-tenant",
  teamId: "test-team",
  name: "Test Workspace",
  slug: "test-workspace",
  role: "maintainer",
  modelKeyCount: 0,
  repoCount: 0,
  createdAt: "2026-12-06",
};

it("reads the approval URL, preserves its code in the form, and supports manual entry", () => {
  const client = createHostedClient(async () => {
    throw new Error("Unexpected request");
  });
  const code = runnerApprovalCode("/runner/approve", "?code=ABCD-EFGH");
  expect(code).toBe("ABCD-EFGH");
  expect(runnerApprovalCode("/runner/approve", "")).toBe("");
  expect(runnerApprovalCode("/setup", "?code=ABCD-EFGH")).toBeUndefined();
  const render = (initialCode: string, role = workspace.role) =>
    renderToStaticMarkup(
      createElement(RunnerApproveScreen, {
        client,
        initialCode,
        workspaces: [{ ...workspace, role }],
        activeWorkspaceId: workspace.id,
      }),
    );
  expect(render(code ?? "")).toContain('value="ABCD-EFGH"');
  expect(render("")).toContain('placeholder="XXXX-XXXX"');
  expect(render("", "viewer")).toContain("owner, admin, or maintainer");
});

it("sends the confirmed workspace, code and optional name, and surfaces rejected approvals", async () => {
  const requests: unknown[] = [];
  const client = createHostedClient(async (path, init) => {
    requests.push([path, JSON.parse(String(init?.body))]);
    return Response.json({ workspaceName: workspace.name });
  });
  await expect(
    approveDevice(client, workspace.id, "abcd efgh", " Test laptop "),
  ).resolves.toMatchObject({ workspaceName: workspace.name });
  await approveDevice(client, workspace.id, "ABCD-EFGH", " ");
  expect(requests).toEqual([
    [
      "/api/hosted/workspaces/test-workspace/runners/device/approve",
      { userCode: "ABCD-EFGH", name: "Test laptop" },
    ],
    ["/api/hosted/workspaces/test-workspace/runners/device/approve", { userCode: "ABCD-EFGH" }],
  ]);
  await expect(approveDevice(client, workspace.id, "bad", "")).rejects.toThrow("device code");
  expect(requests).toHaveLength(2);
  const forbidden = createHostedClient(async () =>
    Response.json({ error: "Role required" }, { status: 403 }),
  );
  await expect(approveDevice(forbidden, workspace.id, "ABCD-EFGH", "")).rejects.toThrow(
    "permission",
  );
});
