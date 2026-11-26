/**
 * ADR-0018's effect guarantees, against a small model of GitHub's pull request rules rather than
 * a list of expected calls: GitHub refuses a second open pull request for one head and base, but
 * not one after the first was closed. Opening a pull request is therefore a `lookup` effect, and
 * its lookup must find its own pull request in any state.
 */
import { createGitHubClient } from "@agentrail/github";
import type { EffectRequest } from "@agentrail/workflow";
import { describe, expect, it } from "vitest";
import { createEffectors } from "../src/index.ts";

const slug = "example/widget";
const runId = "r_guarantee";
const ref = `factory/${runId}/implement`;
const botLogin = "factory[bot]";
const headSha = "a".repeat(40);
const workItem: EffectRequest["workItem"] = {
  id: "wi_guarantee",
  title: "Fix the widget",
  source: { type: "github.issue_labeled", externalId: "#5" },
  requester: { kind: "user", id: "requester" },
  domain: "software",
  repo: slug,
  createdAt: "2026-11-25T12:00:00Z",
};
const change = {
  name: "change",
  type: "git/change",
  hash: `sha256:${"d".repeat(64)}`,
  git: { repo: slug, ref: `refs/heads/${ref}`, baseRef: "main", baseSha: "b".repeat(40), headSha },
};

type Pull = { number: number; state: "open" | "closed"; body: string; login: string };

/** GitHub's pull request list and create, with a reply that can be lost after the write. */
function forge() {
  const pulls: Pull[] = [];
  let loseNextReply = false;
  const json = (value: unknown, status = 200) => Response.json(value, { status });
  const rest = (p: Pull) => ({
    number: p.number,
    state: p.state,
    html_url: `https://github.example/${slug}/pull/${p.number}`,
    body: p.body,
    user: { login: p.login },
    base: { ref: "main" },
    head: { sha: headSha, ref, label: `example:${ref}`, repo: { full_name: slug } },
  });
  const client = createGitHubClient({
    baseUrl: "https://forge.example",
    tokenProvider: { getToken: async () => ({ ok: true, value: "test-token-guarantee" }) },
    maxRetries: 0,
    fetch: async (target, init) => {
      const method = init.method ?? "GET";
      if (target.pathname !== `/repos/${slug}/pulls`) return json({ message: "Not Found" }, 404);
      if (method === "GET") {
        const state = target.searchParams.get("state");
        return json(pulls.filter((p) => state === "all" || p.state === state).map((p) => rest(p)));
      }
      const body = JSON.parse(String(init.body));
      if (pulls.some((p) => p.state === "open"))
        return json({ message: "A pull request already exists" }, 422);
      const pull: Pull = {
        number: pulls.length + 8,
        state: "open",
        body: body.body,
        login: botLogin,
      };
      pulls.push(pull);
      if (loseNextReply) {
        loseNextReply = false;
        throw new TypeError("connection reset after the write");
      }
      return json(rest(pull), 201);
    },
  });
  const open = createEffectors({
    client,
    owner: "example",
    botLogin,
    runBaseUrl: "https://factory.example",
  }).find((e) => e.name === "github.open_pull_request");
  if (!open) throw new Error("missing effector");
  return {
    pulls,
    loseReply: () => {
      loseNextReply = true;
    },
    close: (number: number) => {
      const pull = pulls.find((p) => p.number === number);
      if (pull) pull.state = "closed";
    },
    open: (attempt = 1) =>
      open.apply(
        {
          runId,
          stage: { id: "open_pr", attempt },
          effect: "github.open_pull_request",
          idempotencyKey: `${runId}:open_pr:${attempt}:github.open_pull_request`,
          change,
          workItem,
          params: {},
        },
        new AbortController().signal,
      ),
  };
}

describe("github.open_pull_request is a lookup effect (ADR-0018)", () => {
  it("finds its own pull request after a lost reply, even once a person has closed it", async () => {
    const github = forge();
    github.loseReply();
    // The first delivery opens the pull request, but its reply is lost: the effect looks failed.
    const first = await github.open();
    expect(first).toMatchObject({ ok: false, retryable: true });
    expect(github.pulls).toHaveLength(1);
    // A person closes it before the redelivery; GitHub would now accept a second one.
    github.close(8);
    const again = await github.open();
    expect(again).toMatchObject({ ok: true, result: { number: 8 } });
    expect(github.pulls).toHaveLength(1);
  });

  it("opens a new pull request when the closed one belongs to another effect", async () => {
    const github = forge();
    expect(await github.open(1)).toMatchObject({ ok: true, result: { number: 8 } });
    github.close(8);
    // The stage ran again (a new attempt, a new idempotency key): the closed pull request carries
    // the earlier key's marker, so this effect opens its own.
    expect(await github.open(2)).toMatchObject({ ok: true, result: { number: 9 } });
    expect(github.pulls.map((p) => [p.number, p.state])).toEqual([
      [8, "closed"],
      [9, "open"],
    ]);
  });
});
