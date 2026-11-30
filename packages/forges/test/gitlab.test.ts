import { expect, it } from "vitest";
import { createGitLabClient, statusKey, unresolvedCommitters } from "../src/index.ts";
import { fakeForge, gitlabBinding, gitlabMr, gitlabUser, head, payload, reply } from "./fixture.ts";

it("reads GitLab changes, paged diffs and authenticated reviewer identities", async () => {
  const fake = await fakeForge((req, res) => {
    const path = req.url?.split("?")[0]?.replace("/api/v4/projects/42/", "");
    expect(req.headers["private-token"]).toBe("test-token-forge");
    switch (path) {
      case "merge_requests/2":
        return reply(res, gitlabMr());
      case "merge_requests/2/approvals":
        return reply(res, { iid: 2, approved_by: [{ user: gitlabUser }] });
      case "merge_requests/2/reviewers":
        return reply(res, [{ user: { id: 9, username: "reviewer" }, state: "requested_changes" }]);
      case "merge_requests/2/discussions":
        return reply(res, [{ notes: [{ id: 7, body: "Please revise", author: gitlabUser }] }]);
      case "merge_requests/2/commits":
        return reply(res, [{ id: head, committer_email: "user@example.invalid" }]);
      case "merge_requests/2/diffs":
        if (!req.url?.includes("page=2")) {
          res.setHeader("x-next-page", "2");
          return reply(res, []);
        }
        return reply(res, [
          { new_path: "README.md", new_file: true, diff: "@@ -0,0 +1,1 @@\n+hello" },
        ]);
      default:
        return reply(res, {}, 404);
    }
  });
  try {
    const client = createGitLabClient({ ...fake, binding: gitlabBinding });
    const key = { repoId: "42", number: 2 };
    expect(await client.readChange(key)).toMatchObject({
      head,
      checks: "passed",
      approvals: ["user:gitlab/https%3A%2F%2Fgitlab.example/42"],
    });
    expect(await client.listFiles(key)).toMatchObject([
      { path: "README.md", status: "added", added: 1 },
    ]);
    expect(unresolvedCommitters(await client.listCommits(key))).toEqual([
      { commit: head, excluding: true, kind: "unresolved" },
    ]);
    const reviews = await client.reviews(key);
    expect(reviews.map((r) => r.kind)).toEqual(["approved", "changes_requested", "comment"]);
    expect(reviews[1]?.actor).toEqual({
      kind: "gitlab",
      origin: gitlabBinding.origin,
      userId: "9",
      login: "reviewer",
    });
    expect(await client.reviews(key)).toEqual(reviews);
  } finally {
    await fake.close();
  }
});

it("finds an existing status by pipeline, ref and run/stage key before posting", async () => {
  let writes = 0;
  let last: Record<string, unknown> | undefined;
  const fake = await fakeForge(async (req, res) => {
    if (req.method === "GET") {
      expect(req.url).toContain("pipeline_id=11");
      return reply(res, last ? [last] : []);
    }
    expect(req.url).toContain(`/statuses/${head}`);
    const body = await payload(req);
    writes++;
    last = { ...body, sha: head, id: writes, status: body.state };
    return reply(res, last);
  });
  try {
    const client = createGitLabClient({ ...fake, binding: gitlabBinding });
    const status = {
      sha: head,
      runId: "run",
      stageId: "verify",
      name: "Verify",
      state: "passed" as const,
      url: "https://factory.example/run",
      pipelineId: 11,
      ref: "factory/run/build",
      description: "x".repeat(500),
    };
    expect(await client.publishStatus(status)).toBe("1");
    expect(await client.publishStatus(status)).toBe("1");
    expect(await client.publishStatus({ ...status, state: "pending" })).toBe("1");
    expect(writes).toBe(1);
    expect(last?.name).toBe(statusKey("run", "verify"));
    expect(last?.description).toHaveLength(255);
  } finally {
    await fake.close();
  }
});

it("denies private and loopback origins with the default outbound transport", async () => {
  for (const host of ["127.0.0.1", "10.0.0.1", "[::1]"]) {
    const client = createGitLabClient({
      binding: { ...gitlabBinding, origin: `https://${host}` },
      credential: () => "test-token-forge",
    });
    await expect(client.readChangeState({ repoId: "42", number: 2 })).rejects.toThrow(
      "Outbound destination refused",
    );
  }
});
