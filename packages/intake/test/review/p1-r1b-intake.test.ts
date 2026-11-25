/**
 * REVIEW P1-R1b: proofs for the intake findings in docs/reviews/p1-r1b-codex-code.md.
 *
 * Each test is skipped so CI stays green until the finding is fixed. To see one fail, change
 * `it.skip(` to `it(`. Every test here fails on the code as reviewed (main at 0b67cc3).
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { FactorySpec } from "@agentrail/contracts";
import { createGitHubClient } from "@agentrail/github";
import { fileCredentialStore } from "@agentrail/github-app";
import {
  createPullRequestVerifier,
  type FactoryConfig,
  memoryVerifyLog,
  type RunResolution,
  resolveRun,
  type VerifyPullRequest,
  type VerifyResult,
  verifyRunIdFor,
} from "@agentrail/verify";
import { afterEach, beforeEach, expect, it } from "vitest";
import { upConnection } from "../../../cli/src/up-verify.ts";
import { createPoller } from "../../src/index.ts";
import { forge, pull, repo, sha } from "../forge.ts";

let fake: Awaited<ReturnType<typeof forge>>;
let dir: string;
let now: number;
let calls: string[];
let errors: string[];

beforeEach(async () => {
  fake = await forge();
  dir = mkdtempSync(join(tmpdir(), "sf-p1-r1b-intake-"));
  calls = [];
  errors = [];
  now = 10_000;
});
afterEach(async () => {
  await fake.close();
  rmSync(dir, { force: true, recursive: true });
});

const verified = (headSha = sha("a")): VerifyResult => ({
  ok: true,
  value: {
    status: "verified",
    runId: "r_review",
    workItemId: "w_review",
    passId: "p_review",
    artifactHash: `sha256:${"a".repeat(64)}`,
    headSha,
    outcome: "satisfied",
    workflow: "verify.pull-request",
  },
});

function poller(
  verify: VerifyPullRequest,
  extra: Partial<Parameters<typeof createPoller>[0]> = {},
) {
  return createPoller({
    ...fake.connection,
    repos: [repo],
    cursorPath: join(dir, "cursor.json"),
    now: () => now,
    source: { hasRun: async () => false, append: async () => [] },
    verify: async (target, options) => {
      calls.push(`${target.number}/${target.headSha?.[0]}`);
      return verify(target, options);
    },
    onError: (message) => errors.push(message),
    ...extra,
  });
}
async function cycle(p: ReturnType<typeof poller>) {
  await p.poll();
  await p.idle();
}

it.skip("INR-01: a pull request moved to another base branch is verified again", async () => {
  // Verified against `release`, whose .factory/ may be weaker than main's.
  const pr = pull(1);
  pr.base = { ref: "release", sha: sha("b") };
  fake.pulls.push(pr);
  const p = poller(async (target) => verified(target.headSha));
  try {
    await cycle(p);
    expect(calls).toEqual(["1/a"]);
    // The author edits the PR's base to main. The head commit is the same, so the green
    // "Factory gates" check from the `release` verification is still on it.
    pr.base = { ref: "main", sha: sha("e") };
    await cycle(p);
    await cycle(p);
    expect(calls).toEqual(["1/a", "1/a"]);
  } finally {
    await p.close();
  }
});

it.skip("INR-02: rerun answers when the verification is accepted, not when it ends", async () => {
  fake.pulls.push(pull(1));
  let release = () => {};
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  let first = true;
  const p = poller(async (target) => {
    if (first) first = false;
    else await held;
    return verified(target.headSha);
  });
  try {
    await cycle(p);
    const runId = await verifyRunIdFor(fake.connection.host, repo, 1);
    // `factory up` awaits this promise before it answers POST /runs/:id/actions with 202.
    const answer = await Promise.race([
      p.rerun(runId, []),
      new Promise<string>((resolve) => setTimeout(() => resolve("no answer after 300 ms"), 300)),
    ]);
    expect(answer).toEqual({ ok: true });
  } finally {
    release();
    await p.close();
  }
});

it.skip("INR-03: a closed pull request that is reopened is verified again", async () => {
  const config: FactoryConfig = {
    factory: {
      intake: {
        sources: [
          {
            id: "prs",
            type: "github.pull_request",
            filter: { authors: ["*"] },
            admission: { ignore_bots: false },
            workflow: "verify.pull-request",
          },
        ],
      },
    } as unknown as FactorySpec,
    workflows: [
      {
        name: "verify.pull-request",
        version: 1,
        complete: true,
        spec: {
          stages: [{ id: "verify", kind: "gate", gates: ["diff_limits"] }],
          gates: {
            diff_limits: {
              kind: "builtin.diff_limits",
              max_files: 20,
              max_lines: 400,
              enforcement: "hard_mandatory",
            },
          },
        },
      },
    ],
    gates: {},
    runners: {},
  };
  const log = memoryVerifyLog("review");
  // The real pipeline, as `factory up --verify` builds it, over the fake forge.
  const pipeline = createPullRequestVerifier({
    github: createGitHubClient({
      baseUrl: fake.connection.baseUrl,
      tokenProvider: fake.connection.tokenProvider,
      // The forge adds `state` to a pull request; every other route is the plain fake.
      fetch: (url, init) =>
        /\/pulls\/\d+$/.test(url.pathname) ? fake.connection.fetch(url, init) : fetch(url, init),
    }),
    host: fake.connection.host,
    loadConfig: async () => ({ ok: true, config }),
    log,
    checkRuns: false,
  });
  const results: VerifyResult[] = [];
  fake.pulls.push(pull(1));
  const p = poller(
    async (target, options) => {
      const result = await pipeline(target, options);
      results.push(result);
      return result;
    },
    {
      source: {
        hasRun: async (id) => (await log.runEvents(id)).length > 0,
        append: async () => [],
      },
      resolveRun: async (runId, payload) => {
        const result = await resolveRun(log, runId, payload as RunResolution);
        if (!result.ok) throw new Error(result.error);
      },
    },
  );
  try {
    await cycle(p);
    expect(results.at(-1)).toMatchObject({ ok: true, value: { status: "verified" } });
    fake.closed.set(1, false); // closed without merging
    await cycle(p);
    expect(log.events.some((event) => event.type === "change.resolved")).toBe(true);
    fake.closed.delete(1); // reopened, for instance to start CI again
    await cycle(p);
    // Got: { ok: false, error: "run r_… has already ended (rejected); a reopened PR needs a new
    // run" }, and the poller repeats that call with a backoff for as long as the PR stays open.
    expect(results.at(-1)).toMatchObject({ ok: true });
  } finally {
    await p.close();
  }
});

it.skip("INR-04: the reason a verification failed reaches the operator", async () => {
  fake.pulls.push(pull(1));
  const reason = "workflow verify.pull-request is not in .factory/workflows at the base revision";
  const p = poller(async () => ({ ok: false, error: reason }));
  try {
    await cycle(p);
    // Got: ["Verification failed for acme/widget#1"]. `factory up` prints only that line.
    expect(errors.join("\n")).toContain(reason);
  } finally {
    await p.close();
  }
});

it.skip("INR-05: one pull request the poller cannot parse does not hide the others", async () => {
  // GitHub's schema allows `user: null` on a pull request (pull-request-simple.user).
  const ghost = pull(1);
  (ghost as { user: unknown }).user = null;
  fake.pulls.push(ghost, pull(2));
  const p = poller(async (target) => verified(target.headSha));
  try {
    await cycle(p);
    await cycle(p);
    // Got: [] and "Could not list open PRs for acme/widget" on every scan.
    expect(calls).toContain("2/a");
  } finally {
    await p.close();
  }
});

it.skip("CLI-01: `factory up --verify` with GITHUB_TOKEN set can still write the check run", async () => {
  const connection = await upConnection(
    undefined,
    fileCredentialStore({ dir: join(dir, "apps") }),
    "test-token-env",
  );
  // Got: true. `factory gate run` builds its own provider for the same variable, with the
  // comment "Not `staticToken`: that one is read-only, and the check run is a write."
  expect(connection.tokenProvider.readOnly ?? false).toBe(false);
});
