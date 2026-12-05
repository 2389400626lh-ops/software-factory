import type { ForgeBinding, ForgeChange } from "@agentrail/forges";
import { expect, it, vi } from "vitest";
import { createAzureDevOpsWebhook } from "../../src/azure-devops/index.ts";

const scope = {
  organizationId: "11111111-1111-1111-1111-111111111111",
  projectId: "22222222-2222-2222-2222-222222222222",
};
const binding: ForgeBinding = {
  origin: "https://dev.azure.com",
  repoId: "33333333-3333-3333-3333-333333333333",
  repo: "contoso/tools",
  sourceId: "azure-prs",
  tenantId: "tenant",
  teamId: "team",
  projectId: "project",
};
const secret = "test-token-azure-hook-0N7Fj2JvZIMBxDQP";
const secrets = { sourceId: binding.sourceId, secrets: [secret] };
const change: ForgeChange = {
  repoId: binding.repoId,
  number: 7,
  head: "a".repeat(40),
  base: "b".repeat(40),
  headRef: "topic",
  baseRef: "main",
  sourceRepoId: binding.repoId,
  state: "open",
  title: "Canonical title",
  body: "Canonical body",
  url: "https://dev.azure.com/contoso/pr/7",
  draft: false,
  autoMerge: false,
  checks: "unknown",
  approvals: [],
};
const context = {
  binding,
  scope,
  readChangeState: vi.fn(async () => change),
  readWorkItem: vi.fn(async () => ({
    number: 9,
    revision: 2,
    title: "Canonical work item",
    body: "",
    url: "https://dev.azure.com/contoso/workitem/9",
    state: "Active",
  })),
};

function delivery(headers: Record<string, string>, eventType = "git.pullrequest.updated") {
  return {
    transport: "webhook" as const,
    sourceId: binding.sourceId,
    receivedAt: 0,
    headers,
    body: new TextEncoder().encode(
      JSON.stringify({
        id: "55555555-5555-5555-5555-555555555555",
        eventType,
        resourceContainers: {
          account: { id: scope.organizationId },
          project: { id: scope.projectId },
        },
        resource: {
          id: 9,
          pullRequestId: 7,
          repository: { id: binding.repoId, project: { id: scope.projectId } },
          title: "Forged title",
          url: "https://localhost/never-read",
        },
      }),
    ),
  };
}

it("rejects missing, same-length wrong, different-length wrong, and weak subscription secrets", () => {
  const hooks = createAzureDevOpsWebhook(context);
  expect(hooks.verify(delivery({}), secrets)).toMatchObject({
    ok: false,
    code: "missing_signature",
  });
  for (const value of [secret.toUpperCase(), "wrong", "x"]) {
    expect(
      hooks.verify(delivery({ "x-azure-devops-webhook-secret": value }), {
        ...secrets,
        secrets: value === "x" ? ["x"] : [secret],
      }),
    ).toMatchObject({ ok: false, code: "bad_signature" });
  }
});

it("accepts Basic auth and emits only a canonical PR read, stripping token headers", async () => {
  const hooks = createAzureDevOpsWebhook(context);
  const verified = hooks.verify(
    delivery({ authorization: `Basic ${Buffer.from(`service:${secret}`).toString("base64")}` }),
    secrets,
  );
  if (!verified.ok) throw Error("Expected authenticated webhook");
  expect(verified.delivery.headers).toEqual({});
  expect(context.readChangeState).not.toHaveBeenCalled();
  const result = await hooks.parse(verified.delivery);
  expect(context.readChangeState).toHaveBeenCalledWith(
    { repoId: binding.repoId, number: 7 },
    undefined,
  );
  expect(result).toMatchObject({
    ok: true,
    observations: [
      {
        source: { provider: "azure_devops", auth: "token" },
        type: "azure_devops.pull_request",
        title: change.title,
        body: change.body,
        url: change.url,
        fields: { head: change.head },
      },
    ],
  });
});

it("rereads Boards items, deduplicates canonical revisions, and fails if the reread fails", async () => {
  const hooks = createAzureDevOpsWebhook(context);
  const verified = hooks.verify(
    delivery({ "x-azure-devops-webhook-secret": secret }, "workitem.updated"),
    secrets,
  );
  if (!verified.ok) throw Error("Expected authenticated webhook");
  const result = await hooks.parse(verified.delivery);
  expect(context.readWorkItem).toHaveBeenCalledWith(9, undefined);
  expect(result).toMatchObject({
    ok: true,
    observations: [{ type: "azure_devops.work_item", title: "Canonical work item" }],
  });
  expect(await hooks.parse(verified.delivery)).toEqual(result);

  const offline = createAzureDevOpsWebhook({
    ...context,
    readWorkItem: async () => {
      throw Error("offline");
    },
  });
  await expect(offline.parse(verified.delivery)).rejects.toThrow("offline");
});

it("rejects a different subscription and declines a forged repository hint before reading", async () => {
  const readChangeState = vi.fn(async () => change);
  const hooks = createAzureDevOpsWebhook(
    { ...context, readChangeState },
    { secretHeader: "x-subscription-token" },
  );
  const configured = delivery({ "x-subscription-token": secret });
  expect(hooks.verify(configured, { ...secrets, sourceId: "another-subscription" })).toMatchObject({
    ok: false,
    code: "unsupported",
  });
  const tampered = {
    ...configured,
    body: new TextEncoder().encode(
      new TextDecoder().decode(configured.body).replace(binding.repoId, scope.projectId),
    ),
  };
  const verified = hooks.verify(tampered, {
    ...secrets,
    secrets: ["different-subscription-secret-is-long-enough", secret],
  });
  if (!verified.ok) throw Error("Expected authenticated webhook");
  expect(await hooks.parse(verified.delivery)).toMatchObject({ ok: false, code: "malformed" });
  expect(readChangeState).not.toHaveBeenCalled();
});
