import { expect, it } from "vitest";
import { createAzureDevOpsClient } from "../../src/azure-devops/index.ts";
import { base, gitlabBinding, head, other } from "../fixture.ts";
import { azureFixture } from "./fixture.ts";

it("denies private Azure destinations before dialing", async () => {
  for (const host of ["127.0.0.1", "10.1.2.3", "169.254.169.254", "[::1]", "localhost"]) {
    const { options, transport, requests, key } = azureFixture();
    const client = createAzureDevOpsClient(
      { ...options, binding: { ...gitlabBinding, ...options.binding, origin: `https://${host}` } },
      transport,
    );
    await expect(client.readChange(key)).rejects.toThrow("Outbound destination refused");
    expect(requests).toHaveLength(0);
  }
});

it("refuses private DNS answers and provider redirects", async () => {
  const fake = azureFixture(() => ({ status: 302, headers: { location: "https://127.0.0.1/" } }));
  const { options, transport, requests, key } = fake;
  const client = createAzureDevOpsClient(options, {
    ...transport,
    lookup: async () => [{ address: "10.1.2.3" }],
  });
  await expect(client.readChange(key)).rejects.toThrow("Outbound destination refused");
  expect(requests).toHaveLength(0);

  await expect(createAzureDevOpsClient(options, transport).readChange(key)).rejects.toThrow(
    "Outbound redirect refused",
  );
  expect(requests).toHaveLength(1);
});

it("uses only the guarded relay for a private instance", async () => {
  const fake = azureFixture(() => ({ body: fake.pr() }));
  const { binding, scope, key, transport, requests } = fake;
  const client = createAzureDevOpsClient(
    {
      binding: { ...binding, origin: "https://10.1.2.3" },
      scope,
      relay: {
        endpoint: "https://relay.example/azure",
        connectionId: "enrolled-connection",
        credential: () => "test-token-relay",
      },
    },
    transport,
  );
  expect((await client.readChangeState(key)).head).toBe(head);
  expect(requests).toMatchObject([
    {
      host: "relay.example",
      path: "/azure",
      method: "POST",
      body: { connectionId: "enrolled-connection", method: "GET" },
    },
  ]);
});

it("posts a status only on the iteration whose source commit matches the requested head", async () => {
  const fake = azureFixture(({ path, method, body }) => {
    if (path.endsWith("/iterations"))
      return { body: { value: [{ id: 3, sourceRefCommit: { commitId: head } }] } };
    if (method === "POST") return { body: { id: 6, ...body } };
    return { body: fake.pr() };
  });
  const client = createAzureDevOpsClient(fake.options, fake.transport);
  const status = {
    runId: "run",
    stageId: "build",
    state: "passed" as const,
    name: "build",
    url: "https://factory.example/run",
  };
  await expect(client.publishChangeStatus(fake.key, { ...status, sha: other })).rejects.toThrow();
  expect(fake.requests.filter((x) => x.method === "POST")).toHaveLength(0);
  await expect(client.publishChangeStatus(fake.key, { ...status, sha: head })).resolves.toBe("6");
  expect(fake.requests.at(-1)?.path).toMatch(/\/iterations\/3\/statuses$/);
});

it("provides Azure voter provenance for the current head and ignores group votes", async () => {
  const fake = azureFixture(({ path }) => {
    if (path.endsWith("/iterations"))
      return { body: { value: [{ id: 1, sourceRefCommit: { commitId: head } }] } };
    if (path.endsWith("/refs"))
      return { body: { value: [{ name: "refs/heads/topic", objectId: head }] } };
    return {
      body: fake.pr({
        reviewers: [
          { ...fake.actor, vote: 10 },
          { ...fake.actor, id: fake.scope.projectId, isContainer: true, vote: 10 },
        ],
      }),
    };
  });
  const client = createAzureDevOpsClient(fake.options, fake.transport);
  expect(await client.reviews(fake.key)).toMatchObject([
    {
      head,
      kind: "approved",
      actor: { kind: "azure_devops", origin: fake.binding.origin, userId: fake.actor.id },
    },
  ]);
});

it("paginates PR commits and iteration files using provider cursors", async () => {
  const fake = azureFixture(({ path, query }) => {
    if (path.endsWith("/commits"))
      return query.get("continuationToken")
        ? { body: { value: [{ commitId: base }] } }
        : {
            body: { value: [{ commitId: head }] },
            headers: { "x-ms-continuationtoken": "opaque cursor" },
          };
    if (path.endsWith("/changes"))
      return query.get("$skip") === "1"
        ? {
            body: {
              changeEntries: [
                { item: { path: "/b" }, changeType: "rename, edit", originalPath: "/old" },
              ],
              nextSkip: 0,
              nextTop: 0,
            },
          }
        : {
            body: {
              changeEntries: [{ item: { path: "/a" }, changeType: "add" }],
              nextSkip: 1,
              nextTop: 1,
            },
          };
    if (path.endsWith("/iterations"))
      return { body: { value: [{ id: 1, sourceRefCommit: { commitId: head } }] } };
    return { body: fake.pr() };
  });
  const client = createAzureDevOpsClient(fake.options, fake.transport);
  expect(await client.listCommits(fake.key)).toEqual([{ sha: head }, { sha: base }]);
  expect(await client.listFiles(fake.key)).toEqual([
    { path: "a", status: "added" },
    { path: "b", status: "renamed", previousPath: "old" },
  ]);
});

it("requires a durable fence and performs no second completion when a lost reply advances the target", async () => {
  let destination = base;
  const fake = azureFixture(({ path, method, query }) => {
    if (method === "PATCH") {
      destination = other;
      throw Error("lost completion response");
    }
    if (path.endsWith("/refs")) {
      const target = query.get("filter") === "heads/main";
      return {
        body: {
          value: [
            {
              name: target ? "refs/heads/main" : "refs/heads/topic",
              objectId: target ? destination : head,
            },
          ],
        },
      };
    }
    if (path.endsWith("/iterations")) {
      return {
        body: {
          value: [
            {
              id: 1,
              sourceRefCommit: { commitId: head },
              targetRefCommit: { commitId: base },
              commonRefCommit: { commitId: base },
            },
          ],
        },
      };
    }
    if (path.endsWith("/statuses")) {
      return {
        body: {
          value: [
            {
              id: 1,
              iterationId: 1,
              context: { genre: "checks", name: "build" },
              createdBy: fake.actor,
              state: "succeeded",
            },
          ],
        },
      };
    }
    return { body: fake.pr() };
  });
  const options = {
    ...fake.options,
    requiredStatuses: [{ genre: "checks", name: "build", publisherId: fake.actor.id }],
  };
  const unfenced = createAzureDevOpsClient(options, fake.transport);
  const approved = await unfenced.readChange(fake.key);
  await expect(unfenced.merge(approved)).rejects.toThrow("provider-enforced merge fencing");
  expect(fake.requests.filter((x) => x.method === "PATCH")).toHaveLength(0);

  const fenced = () =>
    createAzureDevOpsClient(
      {
        ...options,
        mergeFence: async (_change, complete) => complete(),
      },
      fake.transport,
    );
  await expect(fenced().merge(approved)).rejects.toThrow("lost completion response");
  await expect(fenced().merge(approved)).rejects.toThrow("approved fast-forward");
  const writes = fake.requests.filter((x) => x.method === "PATCH");
  expect(writes).toHaveLength(1);
  expect(writes[0]?.body).toMatchObject({
    lastMergeSourceCommit: { commitId: head },
    completionOptions: { mergeStrategy: "rebase", bypassPolicy: false },
  });
});

it("never attributes retained votes to a later iteration without verified vote-reset policy", async () => {
  const fake = azureFixture(({ path }) => {
    if (path.endsWith("/iterations"))
      return {
        body: {
          value: [
            { id: 1, sourceRefCommit: { commitId: other } },
            { id: 2, sourceRefCommit: { commitId: head } },
          ],
        },
      };
    return { body: fake.pr({ reviewers: [{ ...fake.actor, vote: 10 }] }) };
  });
  const client = createAzureDevOpsClient(fake.options, fake.transport);
  expect(await client.reviews(fake.key)).toEqual([]);
});
