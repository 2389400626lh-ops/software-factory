import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { staticToken } from "@agentrail/github";
import { describe, expect, it, vi } from "vitest";
import {
  createGitHubCommentPoller,
  createPushIntake,
  GITHUB_ISSUE_COMMENT,
  type GitHubCommentObservation,
  githubCommentPermission,
  openPushAdmissionStore,
} from "../src/index.ts";
import { comment, delivery, issue, now, secret, sourceId } from "./fixtures/github-comment.ts";

const repo = "acme/checkout";
const baseUrl = "https://api.github.example";
const pull = {
  ...issue,
  number: 18,
  html_url: "https://github.example/acme/checkout/pull/18",
  pull_request: {},
};
const pullComment = {
  ...comment,
  id: 1235,
  body: "@factory-bot run Fix CI",
  issue_url: `${baseUrl}/repos/${repo}/issues/18`,
};

describe("GitHub comment polling", () => {
  it("resumes a failed page, handles a cached next page on 304, and shares webhook admission", async () => {
    const dir = mkdtempSync(join(tmpdir(), "intake-github-poll-"));
    try {
      const compiled = createPushIntake({
        sources: [{ id: sourceId, type: GITHUB_ISSUE_COMMENT, workflow: "fix" }],
        sourceSecrets: [{ sourceId, secrets: [secret] }],
        githubCommentPermission: async () => 3,
      });
      if (!compiled.ok) throw Error(compiled.error.join(", "));
      const intake = compiled.value;
      const store = openPushAdmissionStore(join(dir, "admissions"));
      const directory = {
        mode: "solo" as const,
        resolve: () => ({ kind: "user" as const, id: "alex" }),
        roles: () => [],
      };
      const coordinator = {
        recordIntake: vi.fn(async () => ({ ok: true as const, value: undefined })),
        submitWorkItem: vi.fn(async () => ({
          ok: true as const,
          value: { runId: "run-a", workItemId: "wi-a", duplicate: false },
        })),
      };
      await intake.processDelivery(delivery(), now, directory, coordinator, store);
      const observed: GitHubCommentObservation[] = [];
      let failSecond = true;
      const fetch = vi.fn(async (url: URL, request: RequestInit) => {
        if (url.pathname.endsWith("/17")) return Response.json(issue);
        if (url.pathname.endsWith("/18")) return Response.json(pull);
        expect(url.pathname).toBe(`/repos/${repo}/issues/comments`);
        expect(url.searchParams.get("direction")).toBe("asc");
        const page = url.searchParams.get("page");
        const etag = `"page-${page}"`;
        if (page === "2" && failSecond) {
          failSecond = false;
          return new Response(null, { status: 500 });
        }
        if (new Headers(request.headers).get("if-none-match") === etag)
          return new Response(null, { status: 304 });
        const headers = new Headers({ etag });
        if (page === "1") headers.set("link", '<https://untrusted.example/next>; rel="next"');
        const edited = { ...pullComment, id: 1236, updated_at: new Date(now).toISOString() };
        return Response.json(page === "1" ? [comment] : [pullComment, edited], { headers });
      });
      const options = {
        sourceId,
        repo,
        baseUrl,
        host: "github.example",
        tokenProvider: staticToken("test-token-fake-forge"),
        cursorPath: join(dir, "comments.json"),
        botLogin: "factory-bot",
        fetch,
        now: () => now,
        receive: async (event: GitHubCommentObservation, at: number) => {
          observed.push(event);
          return intake.processPolledGitHubComment(event, at, directory, coordinator, store);
        },
      };

      expect((await createGitHubCommentPoller(options).poll()).ok).toBe(false);
      expect((await createGitHubCommentPoller(options).poll()).ok).toBe(true);
      expect(observed.map(({ deliveryId, target }) => [deliveryId, target.kind])).toEqual([
        [`${sourceId}:1234`, "issue"],
        [`${sourceId}:1235`, "pull_request"],
        [`${sourceId}:1236`, "pull_request"],
      ]);
      expect(coordinator.recordIntake).toHaveBeenLastCalledWith(
        expect.objectContaining({ outcome: "ignored", reason: "comment_edited" }),
      );
      expect(coordinator.submitWorkItem).toHaveBeenCalledTimes(2);
      expect(coordinator.submitWorkItem).toHaveBeenLastCalledWith(
        expect.objectContaining({
          body: "Fix CI",
          source: expect.objectContaining({ externalId: `${repo}#18`, url: pull.html_url }),
        }),
      );

      fetch.mockClear();
      const reopened = createGitHubCommentPoller(options);
      expect((await reopened.poll()).ok).toBe(true);
      expect(
        fetch.mock.calls.map(([url, req]) => [
          url.searchParams.get("page"),
          new Headers(req.headers).get("if-none-match"),
        ]),
      ).toEqual([
        ["1", '"page-1"'],
        ["2", '"page-2"'],
      ]);
      expect(observed).toHaveLength(3);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("checks repository permissions against the numeric GitHub subject", async () => {
    const get = vi.fn(async () => Response.json({ user: { id: 42 }, permission: "write" }));
    const lookup = githubCommentPermission(get);
    expect(await lookup(repo, { kind: "github", login: "alex", id: 42 })).toBe(3);
    expect(await lookup(repo, { kind: "github", login: "alex", id: 63 })).toBe(0);
    expect(get).toHaveBeenCalledWith(`repos/${repo}/collaborators/alex/permission`, null, [404]);
  });
});
