import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { validate } from "@agentrail/contracts";
import { type CatalogFact, type CoreSource, toEvents } from "@agentrail/server";
import { type VerifyPullRequest, verifyRunIdFor } from "@agentrail/verify";
import { afterEach, beforeEach, expect, it } from "vitest";
import { createPoller } from "../src/index.ts";
import { forge, pull, repo, sha } from "./forge.ts";

let fake: Awaited<ReturnType<typeof forge>>;
let dir: string;
let now: number;
let events: CatalogFact[];
let calls: string[];
const skipped = {
  ok: true,
  value: { status: "skipped", reason: "already_verified", detail: "cached" },
} as const;
beforeEach(async () => {
  fake = await forge();
  dir = mkdtempSync(join(tmpdir(), "sf-p1-13-"));
  calls = [];
  events = [];
  now = 10000;
});
afterEach(async () => {
  await fake.close();
  rmSync(dir, { force: true, recursive: true });
});
function poller(
  verify: VerifyPullRequest = async () => skipped,
  concurrency = 2,
  append: CoreSource["append"] = async (facts) => {
    events.push(...facts);
    return [];
  },
) {
  return createPoller({
    ...fake.connection,
    repos: [repo],
    cursorPath: join(dir, "cursor.json"),
    now: () => now,
    source: {
      hasRun: async () => false,
      append,
    },
    verify: async (target, opts) => {
      calls.push(`${target.number}/${target.headSha?.[0]}`);
      return verify(target, opts);
    },
    concurrency,
    onError: () => {},
  });
}
async function cycle(p: ReturnType<typeof poller>) {
  await p.poll();
  await p.idle();
}
it("resumes all ETag pages, retries a newly labeled PR, and verifies one new head", async () => {
  const first = pull(1),
    second = pull(2);
  fake.pulls.push(first, second);
  let p = poller(async () => ({
    ok: true,
    value: { status: "skipped", reason: "no_matching_source", detail: "labels" },
  }));
  await cycle(p);
  await cycle(p);
  await p.close();
  p = poller();
  await cycle(p);
  expect(calls).toEqual(["1/a", "2/a"]);
  expect(fake.conditions.slice(-2).every(Boolean)).toBe(true);
  second.labels = ["factory"];
  await cycle(p);
  second.head.sha = sha("c");
  await cycle(p);
  await cycle(p);
  expect(calls).toEqual(["1/a", "2/a", "2/a", "2/c"]);
  await p.close();
});
it("backs off across restart on primary and secondary limits", async () => {
  fake.pulls.push(pull(1));
  let p = poller();
  for (const headers of [
    new Headers({ "x-ratelimit-remaining": "0", "x-ratelimit-reset": "20" }),
    new Headers({ "retry-after": "10" }),
  ]) {
    fake.fail(new Response(null, { status: 403, headers }));
    await cycle(p);
    await p.close();
    p = poller();
    const count = fake.conditions.length;
    now += 9999;
    await cycle(p);
    expect(fake.conditions.length).toBe(count);
    now++;
  }
  await cycle(p);
  expect(calls).toEqual(["1/a"]);
  await p.close();
});
it("uses a canonical run id and appends each merged or closed resolution once", async () => {
  fake.pulls.push(pull(1), pull(2));
  let p = poller();
  await cycle(p);
  fake.closed.set(1, true);
  fake.closed.set(2, false);
  await cycle(p);
  await p.close();
  p = poller();
  await cycle(p);
  expect(events).toHaveLength(2);
  for (const [i, event] of toEvents(events).entries()) {
    const id = await verifyRunIdFor(fake.connection.host, repo, i + 1);
    expect(validate("Event", event).ok).toBe(true);
    expect(event).toMatchObject({
      stream: `run:${id}`,
      payload: {
        runId: id,
        resolution: i === 0 ? "merged" : "closed",
        headSha: sha("a"),
        observedVia: "poll",
        artifactHash: expect.stringMatching(/^sha256:/),
      },
    });
    if (i === 0) expect(event.payload).toMatchObject({ mergeSha: sha("d") });
    else expect(event.payload).not.toHaveProperty("mergeSha");
  }
  await p.close();
});
it("retries an infrastructure error on a later 304 after backoff", async () => {
  fake.pulls.push(pull(1));
  const p = poller(async () =>
    calls.length === 1 ? { ok: false, error: "unavailable" } : skipped,
  );
  await cycle(p);
  await cycle(p);
  expect(calls).toHaveLength(1);
  now += 1000;
  await cycle(p);
  await cycle(p);
  expect(calls).toHaveLength(2);
  await p.close();
});
it("bounds concurrent work and replaces queued heads, including a push to a busy PR", async () => {
  const a = pull(1),
    b = pull(2),
    c = pull(3);
  fake.pulls.push(a, b, c);
  let release = () => {};
  const wait = new Promise<void>((r) => {
    release = r;
  });
  const active = new Set<number>();
  let peak = 0;
  let overlap = false;
  const p = poller(async (target) => {
    if (active.has(target.number)) overlap = true;
    active.add(target.number);
    peak = Math.max(peak, active.size);
    await wait;
    active.delete(target.number);
    return skipped;
  });
  await p.poll();
  a.head.sha = sha("b");
  c.head.sha = sha("b");
  await p.poll();
  c.head.sha = sha("c");
  await p.poll();
  expect(calls).toEqual(["1/a", "2/a"]);
  release();
  await p.idle();
  expect(peak).toBe(2);
  expect(overlap).toBe(false);
  expect(calls.slice(2).sort()).toEqual(["1/b", "3/c"]);
  await p.close();
});

it("replays an undelivered resolution with the original payload after restart and reopen", async () => {
  const a = pull(1);
  fake.pulls.push(a);
  let p = poller(undefined, 2, async (facts) => {
    events.push(...facts);
    throw Error("unavailable");
  });
  await cycle(p);
  fake.closed.set(1, false);
  await cycle(p);
  await p.close();
  fake.closed.delete(1);
  a.base.sha = sha("e");
  p = poller();
  await cycle(p);
  await cycle(p);
  expect(events).toHaveLength(2);
  expect(events[1]).toEqual(events[0]);
  await p.close();
});

it("does not fetch a pagination link on a different origin", async () => {
  const requested: string[] = [];
  fake.connection.fetch = async (url) => {
    requested.push(url.origin);
    return Response.json([], { headers: { link: '<http://elsewhere.invalid/page>; rel="next"' } });
  };
  const p = poller();
  try {
    await cycle(p);
    expect(requested).toEqual([new URL(fake.connection.baseUrl).origin]);
  } finally {
    await p.close();
  }
});

it("holds queued verification until a bounded quota reset, including after restart", async () => {
  fake.pulls.push(pull(1));
  const get = fake.connection.fetch;
  fake.connection.fetch = async (url, init) => {
    const response = await get(url, init);
    response.headers.set("x-ratelimit-remaining", "0");
    response.headers.set("x-ratelimit-reset", "4102444800");
    return response;
  };
  let p = poller();
  await cycle(p);
  expect(calls).toEqual([]);
  await p.close();
  fake.connection.fetch = get;
  p = poller();
  try {
    now += 3_599_999;
    await cycle(p);
    expect(calls).toEqual([]);
    now++;
    await cycle(p);
    expect(calls).toEqual(["1/a"]);
  } finally {
    await p.close();
  }
});

it("does not publish a closure for a PR with no verified run", async () => {
  fake.pulls.push(pull(1));
  const p = poller(async () => ({
    ok: true,
    value: { status: "skipped", reason: "no_matching_source", detail: "unmatched" },
  }));
  try {
    await cycle(p);
    fake.closed.set(1, false);
    await cycle(p);
    expect(events).toEqual([]);
  } finally {
    await p.close();
  }
});

it("stops automatic retries after three failures across restarts, until the version changes", async () => {
  const pr = pull(1);
  fake.pulls.push(pr);
  const verify = async () => ({ ok: false as const, error: "missing configuration" });
  let p = poller(verify);
  for (let attempt = 0; attempt < 3; attempt++) {
    await cycle(p);
    now += 10_000;
  }
  await p.close();
  p = poller(verify);
  try {
    await cycle(p);
    expect(calls).toHaveLength(3);
    pr.base.sha = sha("c");
    await cycle(p);
    expect(calls).toHaveLength(4);
  } finally {
    await p.close();
  }
});

it("retries a head whose check run wasn't published, then stops once it is", async () => {
  fake.pulls.push(pull(1));
  const runId = await verifyRunIdFor("github.com", repo, 1);
  const published: (number | undefined)[] = [undefined, 42];
  const p = createPoller({
    ...fake.connection,
    repos: [repo],
    cursorPath: join(dir, "cursor.json"),
    now: () => now,
    source: { hasRun: async () => false, append: async () => [] },
    expectCheckRuns: true,
    verify: async (target) => {
      calls.push(`${target.number}/${target.headSha?.[0]}`);
      const checkRunId = published.shift();
      return {
        ok: true,
        value: {
          status: "verified",
          runId,
          workItemId: "w_1",
          passId: `${runId}.p1`,
          artifactHash: `sha256:${"a".repeat(64)}`,
          headSha: target.headSha ?? sha("a"),
          outcome: "satisfied",
          workflow: "verify.pull-request",
          ...(checkRunId === undefined ? {} : { checkRunId }),
        },
      };
    },
    onError: () => {},
  });
  await cycle(p);
  expect(calls).toEqual(["1/a"]);
  now += 60_000; // past the retry backoff
  await cycle(p);
  expect(calls).toEqual(["1/a", "1/a"]);
  now += 60_000;
  await cycle(p);
  expect(calls).toEqual(["1/a", "1/a"]);
  await p.close();
});
