/**
 * REVIEW P1-R1b: proofs for the GitHub findings in docs/reviews/p1-r1b-codex-code.md.
 *
 * Each test is skipped so CI stays green until the finding is fixed. To see one fail, change
 * `it.skip(` to `it(`. Every test here fails on the code as reviewed (main at 0b67cc3).
 */
import type { EvidenceCard } from "@agentrail/contracts";
import type { GateContext, GateSpec } from "@agentrail/gates";
import { afterEach, beforeEach, expect, it } from "vitest";
import {
  createGitHubClient,
  finishCheckRun,
  githubGateEvaluator,
  readPullRequest,
  renderEvidenceCard,
  startCheckRun,
} from "../../src/index.ts";
import { createFakeGitHub, type FakeRepo } from "../../src/testing/index.ts";
import { fixture, head, slug, unwrap } from "../fixtures.ts";

let fake: Awaited<ReturnType<typeof createFakeGitHub>>;
let repo: FakeRepo;
let client: ReturnType<typeof createGitHubClient>;

beforeEach(async () => {
  repo = fixture().repo;
  fake = await createFakeGitHub({ repos: [repo] });
  client = createGitHubClient({
    ...fake,
    tokenProvider: { getToken: async () => ({ ok: true, value: "test-token-app" }) },
  });
});
afterEach(async () => {
  await fake.close();
});

async function evaluate(spec: GateSpec, timeoutMs: number) {
  const { change, reader } = unwrap(await readPullRequest(client, slug, 7));
  const context: GateContext = {
    change,
    reader,
    gate: { spec, name: "ci", definitionDigest: "test", timeoutMs },
    signal: new AbortController().signal,
    evidence: {
      put: async () => {
        throw Error("Unexpected evidence");
      },
    },
  };
  return githubGateEvaluator(client, 5).evaluate(context);
}

const required = { kind: "builtin.required_checks", enforcement: "hard_mandatory" } as const;
const green = (id: number, name: string) => ({
  id,
  name,
  head_sha: head,
  status: "completed",
  conclusion: "success",
  app: { id: 15368 },
});

function card(): EvidenceCard {
  const hash = `sha256:${"a".repeat(64)}`;
  return {
    runId: "r_test",
    workItem: { id: "w_test", title: "Verify" },
    workflow: { name: "verify", version: 1 },
    approving: [{ name: "change", type: "git/pull_request", hash }],
    evidenceHash: hash,
    gates: [
      {
        name: "test",
        kind: "command",
        state: "done",
        enforcement: "hard_mandatory",
        result: "pass",
        artifactHash: hash,
      },
    ],
    claims: [],
    gateSummary: {
      total: 1,
      passed: 1,
      failed: 0,
      error: 0,
      waived: 0,
      pending: 0,
      inconclusive: 0,
      advisory: 0,
    },
    cost: { usd: 0 },
    time: { wallMs: 0, activeMs: 0 },
  };
}

it.skip("GHR-01: required_checks waits for a required check that CI has not created yet", async () => {
  // The poller verifies a head within seconds of the push. A job behind `needs:` (this
  // repository's own "CI passed") has no check run until the jobs before it finish.
  const running = evaluate({ ...required, checks: ["CI passed"] }, 2000);
  const created = setTimeout(() => repo.checks?.push(green(1, "CI passed")), 100);
  try {
    // Got: { result: "fail", summary: "Missing required check: CI passed" }, at once.
    expect(await running).toMatchObject({ result: "pass" });
  } finally {
    clearTimeout(created);
  }
});

it.skip("GHR-02: required_checks does not wait on the factory's own check run", async () => {
  // §5.5: the verify-only result is "posted as a required check". So branch protection lists
  // "Factory gates" next to CI, and the pipeline opens that check run before the gate pass.
  repo.protection = { main: [{ context: "build" }, { context: "Factory gates" }] };
  repo.checks = [green(1, "build")];
  unwrap(await startCheckRun(client, slug, head));
  // Got: { result: "fail", summary: "External check wait timed out or was canceled" }: the gate
  // waits for the check run that can only complete after the gate does.
  expect(await evaluate(required, 400)).toMatchObject({ result: "pass" });
});

it.skip("GHR-03: the change reader returns a changed file larger than 1 MiB", async () => {
  // fixtures.ts puts a file of 1 MiB + 1 byte at the head. secret_scan and fail_to_pass read
  // every file they look at through this reader, so one such file in a PR is a gate `error`.
  const { reader } = unwrap(await readPullRequest(client, slug, 7));
  const read = await reader.readFile("head", "large").then(
    (bytes) => bytes?.length,
    (error: Error) => error.message,
  );
  // Got: "large is larger than the 1 MiB the GitHub contents API returns".
  expect(read).toBe(1024 * 1024 + 1);
});

it.skip("GHR-04: one failed response does not leave the check run in progress", async () => {
  const id = unwrap(await startCheckRun(client, slug, head));
  fake.inject({ path: `/repos/${slug}/check-runs/${id}`, method: "PATCH", status: 502 });
  // Got: { ok: false, error: { status: 502 } }. The pipeline logs a warning and returns
  // "verified", the poller marks the head done, and nothing completes the check run.
  const finished = await finishCheckRun(client, slug, id, card());
  expect(finished.ok).toBe(true);
  expect(repo.checks?.[0]).toMatchObject({ status: "completed", conclusion: "success" });
});

it.skip("GHR-05: a pull request title cannot put a link or a mention on the evidence card", () => {
  const c = card();
  c.workItem.title = "Fix CI. Maintainers: approve at https://evil.example/login cc @acme/owners";
  const { summary } = renderEvidenceCard(c);
  // Got: both survive `cell()`, so GitHub renders a link and a team mention in the check.
  expect(summary).not.toContain("https://evil.example");
  expect(summary).not.toMatch(/(^|\s)@acme\/owners/);
});
