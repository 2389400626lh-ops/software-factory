import { createGitHubClient } from "@agentrail/github";
import type { EffectRequest } from "@agentrail/workflow";
import { describe, expect, it } from "vitest";
import { createEffectors } from "../../src/index.ts";

const slug = "example/widget";
const runId = "r_sample";
const headSha = "a".repeat(40);
const baseSha = "b".repeat(40);
const ref = "factory/r_sample/implement";
const botLogin = "factory[bot]";
const git = { repo: slug, ref: `refs/heads/${ref}`, baseRef: "main", baseSha, headSha };
const change = { name: "change", type: "git/change", hash: `sha256:${"d".repeat(64)}`, git };
const workItem: EffectRequest["workItem"] = {
  id: "wi_sample",
  title: "Fix the widget",
  source: { type: "github.issue_labeled", externalId: "#5" },
  requester: { kind: "user", id: "requester" },
  domain: "software",
  repo: slug,
  createdAt: "2026-11-25T12:00:00Z",
};

describe("p1-r2c GitHub effectors pull request and revert integrity", () => {
  for (const [state, base] of [
    ["closed", "main"],
    ["open", "other"],
  ] as const) {
    it(`[SYS-04] github.open_pull_request skips a ${state} PR targeting ${base} on the same head ref`, async () => {
      let createdPull = false;
      const client = createGitHubClient({
        baseUrl: "https://recording.example",
        tokenProvider: { getToken: async () => ({ ok: true, value: "test-token-effector" }) },
        maxRetries: 0,
        fetch: async (url, init) => {
          const method = init.method ?? "GET";
          if (method === "GET" && url.pathname.endsWith("/pulls")) {
            return Response.json([
              {
                number: 4,
                state,
                html_url: `https://github.example/${slug}/pull/4`,
                head: {
                  sha: "0".repeat(40),
                  ref,
                  label: `example:${ref}`,
                  repo: { full_name: slug },
                },
                base: { ref: base },
                body: "Old manually closed PR",
                user: { login: "alice" },
              },
            ]);
          }
          if (method === "POST" && url.pathname.endsWith("/pulls")) {
            createdPull = true;
            return Response.json(
              {
                number: 9,
                state: "open",
                html_url: `https://github.example/${slug}/pull/9`,
                head: { sha: headSha, ref, label: `example:${ref}`, repo: { full_name: slug } },
                base: { ref: "main" },
                body: JSON.parse(String(init.body)).body,
                user: { login: botLogin },
              },
              { status: 201 },
            );
          }
          throw new Error(`Unexpected request: ${method} ${url.pathname}`);
        },
      });
      const registry = createEffectors({
        client,
        owner: "example",
        botLogin,
        runBaseUrl: "https://factory.example",
      });
      const open = registry.find((e) => e.name === "github.open_pull_request");
      expect(open).toBeDefined();
      if (!open) return;

      const result = await open.apply(
        {
          runId,
          stage: { id: "open_pr", attempt: 1 },
          effect: "github.open_pull_request",
          idempotencyKey: `${runId}:open_pr:1:github.open_pull_request`,
          change,
          workItem,
          params: {},
        },
        new AbortController().signal,
      );
      expect(createdPull).toBe(true);
      expect(result).toMatchObject({ ok: true, result: { number: 9, headSha } });
    });
  }

  it("[SYS-17] github.revert resolves PR number from params.pullRequest (emitted by workflow decide.ts) and includes params.reason", async () => {
    let revertBody = "";
    const client = createGitHubClient({
      baseUrl: "https://recording.example",
      tokenProvider: { getToken: async () => ({ ok: true, value: "test-token-effector" }) },
      maxRetries: 0,
      fetch: async (url, init) => {
        const method = init.method ?? "GET";
        if (method === "POST" && url.pathname === "/graphql") {
          const parsed = JSON.parse(String(init.body)) as {
            query: string;
            variables: Record<string, unknown>;
          };
          if (parsed.query.includes("EffectPullRequest") && parsed.variables.number === 8) {
            return Response.json({
              data: {
                repository: {
                  pullRequest: {
                    id: "PR_merged_8",
                    number: parsed.variables.number,
                    url: `https://github.example/${slug}/pull/${parsed.variables.number}`,
                    headRefOid: headSha,
                    merged: true,
                    mergedAt: "2026-11-25T12:00:00Z",
                  },
                },
              },
            });
          }
          if (parsed.query.includes("EffectRevert")) {
            revertBody = String((parsed.variables.input as { body?: string }).body ?? "");
            return Response.json({
              data: {
                revertPullRequest: {
                  revertPullRequest: {
                    number: 10,
                    url: `https://github.example/${slug}/pull/10`,
                    headRefOid: "e".repeat(40),
                    isDraft: true,
                  },
                },
              },
            });
          }
        }
        if (
          method === "GET" &&
          url.pathname.endsWith("/pulls") &&
          url.searchParams.get("sort") === "created" &&
          url.searchParams.get("direction") === "desc"
        ) {
          return Response.json([]);
        }
        throw new Error(`Unexpected request: ${method} ${url.pathname}`);
      },
    });
    const registry = createEffectors({
      client,
      owner: "example",
      botLogin,
      runBaseUrl: "https://factory.example",
    });
    const revert = registry.find((e) => e.name === "github.revert");
    expect(revert).toBeDefined();
    if (!revert) return;

    // Matches what packages/workflow/src/decide.ts:1748 emits on `revert` when change is omitted.
    const result = await revert.apply(
      {
        runId,
        stage: { id: "revert", attempt: 1 },
        effect: "github.revert",
        idempotencyKey: `${runId}:revert:1:github.revert`,
        workItem,
        params: {
          reason: "Causes production regression in checkout",
          pullRequest: {
            number: 8,
            url: `https://github.example/${slug}/pull/8`,
            status: "merged",
          },
        },
      },
      new AbortController().signal,
    );
    expect(result.ok).toBe(true);
    expect(revertBody).toContain("Causes production regression in checkout");
  });
});
