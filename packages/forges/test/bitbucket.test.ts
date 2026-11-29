import { expect, it } from "vitest";
import { createBitbucketClient, unresolvedCommitters } from "../src/index.ts";
import {
  bitbucketBinding,
  bitbucketPr,
  bitbucketUser,
  fakeForge,
  head,
  payload,
  reply,
  repoId,
  workspaceId,
} from "./fixture.ts";

it("reads Bitbucket diffstat, review states and build status with immutable repository binding", async () => {
  const user = { uuid: "{dddddddd-dddd-dddd-dddd-dddddddddddd}", nickname: "reviewer" };
  const fake = await fakeForge(async (req, res) => {
    const path = req.url?.split("?")[0]?.split("/").slice(5).join("/");
    if (path === "pullrequests/2")
      return reply(
        res,
        bitbucketPr({
          participants: [
            { user: bitbucketUser, approved: true },
            { user, state: "changes_requested" },
          ],
        }),
      );
    if (path === "pullrequests/2/commits")
      return reply(res, { values: [{ hash: head, author: { user } }] });
    if (path === "pullrequests/2/diffstat")
      return reply(res, {
        values: [
          {
            status: "renamed",
            old: { path: "old" },
            new: { path: "new" },
            lines_added: 1,
            lines_removed: 0,
          },
        ],
      });
    if (path === "pullrequests/2/comments")
      return reply(res, { values: [{ id: 1, user, content: { raw: "Looks good" } }] });
    if (path === `commit/${head}/statuses`)
      return reply(res, { values: [{ state: "INPROGRESS" }] });
    if (path === `commit/${head}/statuses/build`) return reply(res, await payload(req), 201);
    return reply(res, {}, 404);
  });
  try {
    const client = createBitbucketClient({ ...fake, binding: bitbucketBinding, workspaceId });
    const key = { repoId, number: 2 };
    expect(await client.readChange(key)).toMatchObject({ head, checks: "pending" });
    expect(await client.listFiles(key)).toMatchObject([
      { path: "new", previousPath: "old", status: "renamed" },
    ]);
    expect(unresolvedCommitters(await client.listCommits(key))).toMatchObject([
      { commit: head, excluding: true },
    ]);
    expect((await client.reviews(key)).map((r) => r.kind)).toEqual([
      "approved",
      "changes_requested",
      "comment",
    ]);
    const status = {
      sha: head,
      runId: "run",
      stageId: "verify",
      name: "Verify",
      state: "pending" as const,
      url: "https://factory.example/run",
    };
    expect(await client.publishStatus(status)).toBe(
      await client.publishStatus({ ...status, state: "passed" }),
    );
    await expect(client.readChange({ ...key, repoId: "wrong" })).rejects.toThrow("repository");
  } finally {
    await fake.close();
  }
});

it("refuses a pagination URL outside the exact Bitbucket collection", async () => {
  let requests = 0;
  const fake = await fakeForge((_req, res) => {
    requests++;
    return reply(res, {
      values: [],
      next: "https://api.bitbucket.org/2.0/repositories/other/repo/pullrequests",
    });
  });
  try {
    const client = createBitbucketClient({ ...fake, binding: bitbucketBinding, workspaceId });
    await expect(client.findByHead("factory/run/build")).rejects.toThrow("escaped");
    expect(requests).toBe(1);
  } finally {
    await fake.close();
  }
});
