import { createServer, request } from "node:http";
import { createAzureDevOpsClient, createForgejoAdapter } from "@agentrail/forges";
import { base, gitlabBinding, head, other, reply } from "@agentrail/forges/testing";
import { expect, it } from "vitest";
import { conformance } from "./check-fixture.ts";

conformance("forges", "reconciles ambiguous Azure and Forgejo writes and refuses moved heads");
conformance("jira", "binds HMAC and Connect JWT to the delivery and reconciles return transitions");
conformance(
  "teams",
  "hands off forwarded and high-risk cards and commits a single decision per nonce",
);
conformance(
  "id-jag",
  "exchanges a delegated assertion and rechecks cached MCP access after SCIM revocation",
);

it("refuses both merges after the approved source heads advance", async () => {
  let current = head;
  const writes: string[] = [];
  const publisher = "44444444-4444-4444-4444-444444444444";
  const scope = {
    organization: "fixture",
    organizationId: "11111111-1111-1111-1111-111111111111",
    projectId: "22222222-2222-2222-2222-222222222222",
  };
  const binding = {
    ...gitlabBinding,
    origin: "https://azure.example.test",
    repoId: "33333333-3333-3333-3333-333333333333",
  };
  const server = createServer((req, res) => {
    if (req.method !== "GET") writes.push("azure");
    const path = new URL(req.url!, "http://localhost").pathname;
    if (path.endsWith("/iterations"))
      return reply(res, {
        value: [
          {
            id: 1,
            sourceRefCommit: { commitId: current },
            targetRefCommit: { commitId: base },
            commonRefCommit: { commitId: base },
          },
        ],
      });
    if (path.endsWith("/statuses"))
      return reply(res, {
        value: [
          {
            context: { genre: "checks", name: "build" },
            createdBy: { id: publisher },
            state: "succeeded",
          },
        ],
      });
    reply(res, {
      repository: { id: binding.repoId, project: { id: scope.projectId } },
      pullRequestId: 3,
      status: "active",
      title: "Fixture",
      sourceRefName: "refs/heads/topic",
      targetRefName: "refs/heads/main",
      lastMergeSourceCommit: { commitId: current },
      lastMergeTargetCommit: { commitId: base },
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const addr = server.address();
    if (!addr || typeof addr === "string") throw Error("missing fixture listener");
    const azure = createAzureDevOpsClient(
      {
        scope,
        binding,
        credential: () => "test-token-azure",
        mergeFence: (_, complete) => complete(),
        requiredStatuses: [{ genre: "checks", name: "build", publisherId: publisher }],
      },
      {
        lookup: async () => [{ address: "8.8.8.8" }],
        request: (options, respond) =>
          request(
            {
              hostname: "127.0.0.1",
              port: addr.port,
              path: options.path,
              method: options.method,
              headers: options.headers,
              agent: false,
            },
            respond,
          ),
      },
    );
    const forgejo = createForgejoAdapter({
      binding: { ...gitlabBinding, repoId: "17", origin: "https://forge.example.test" },
      transport: {
        kind: "byo_worker_relay",
        async send(req) {
          if (req.method !== "GET") writes.push("forgejo");
          if (!req.path.includes("/pulls/")) return Response.json({ id: 17 });
          return Response.json({
            number: 3,
            title: "Fixture",
            state: "open",
            merged: false,
            draft: false,
            body: "",
            head: { sha: current, repo_id: 17, ref: "topic" },
            base: { sha: base, repo_id: 17, ref: "main" },
            user: { id: 6, login: "author" },
            updated_at: "2026-12-04T00:00:00Z",
          });
        },
      },
    });
    const approved = await azure.readChange({ repoId: binding.repoId, number: 3 });
    expect(approved.checks).toBe("passed");
    const fj = await forgejo.readChangeState({ repoId: "17", number: 3 });
    expect([approved.head, fj.head]).toEqual([head, head]);
    current = other;
    await expect(azure.merge(approved)).rejects.toThrow("preconditions changed");
    await expect(forgejo.merge(fj)).rejects.toThrow("precondition changed");
    expect(writes).toEqual([]);
  } finally {
    await new Promise<void>((resolve, reject) => {
      server.close((e) => (e ? reject(e) : resolve()));
      server.closeAllConnections();
    });
  }
});
