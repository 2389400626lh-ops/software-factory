import type { EvidenceCard, GateRow } from "@agentrail/contracts";
import type { GateContext, GateSpec } from "@agentrail/gates";
import { afterEach, beforeEach, expect, it } from "vitest";
import {
  checkConclusion,
  createGitHubClient,
  finishCheckRun,
  githubGateEvaluator,
  readPullRequest,
  renderEvidenceCard,
  startCheckRun,
} from "../src/index.ts";
import { createFakeGitHub, type FakeRepo } from "../src/testing/index.ts";
import { fixture, head, slug, unwrap } from "./fixtures.ts";

let fake: Awaited<ReturnType<typeof createFakeGitHub>>,
  repo: FakeRepo,
  client: ReturnType<typeof createGitHubClient>;
beforeEach(async () => {
  repo = fixture().repo;
  fake = await createFakeGitHub({ repos: [repo], pageSize: 1 });
  client = createGitHubClient({
    ...fake,
    tokenProvider: { getToken: async () => ({ ok: true, value: "test-token-app" }) },
  });
});
afterEach(async () => {
  await fake.close();
});
async function evaluate(spec: GateSpec, timeoutMs = 2000, signal = new AbortController().signal) {
  const { change, reader } = unwrap(await readPullRequest(client, slug, 7));
  const context: GateContext = {
    change,
    reader,
    gate: { spec, name: "ci", definitionDigest: "test", timeoutMs },
    signal,
    evidence: {
      put: async () => {
        throw Error("Unexpected evidence");
      },
    },
  };
  return githubGateEvaluator(client, 5).evaluate(context);
}
const required = { kind: "builtin.required_checks", enforcement: "hard_mandatory" } as const;
it("uses branch protection, source app, head and the newest status per context", async () => {
  repo.protection = { main: [{ context: "build", app_id: 99 }, { context: "lint" }] };
  repo.checks = [
    {
      id: 1,
      name: "build",
      head_sha: head,
      status: "completed",
      conclusion: "success",
      app: { id: 8 },
    },
  ];
  repo.statuses = [
    { sha: head, context: "lint", state: "success" },
    { sha: head, context: "lint", state: "failure" },
    { sha: head, context: "build", state: "success" },
  ];
  expect((await evaluate(required, 150)).result).toBe("fail");
  repo.checks.push({
    id: 2,
    name: "build",
    head_sha: head,
    status: "completed",
    conclusion: "success",
    app: { id: 99 },
  });
  expect((await evaluate(required)).result).toBe("pass");
  repo.statuses.unshift({ sha: head, context: "lint", state: "failure" });
  expect((await evaluate(required)).result).toBe("fail");
  expect((await evaluate({ ...required, checks: ["absent"] }, 150)).result).toBe("fail");
});
it("counts neutral and skipped check runs as passing, as branch protection does", async () => {
  repo.checks = ["success", "neutral", "skipped"].map((conclusion, i) => ({
    id: 10 + i,
    name: `job-${conclusion}`,
    head_sha: head,
    status: "completed",
    conclusion,
    app: { id: 8 },
  }));
  const checks = ["job-success", "job-neutral", "job-skipped"];
  expect((await evaluate({ ...required, checks })).result).toBe("pass");
  repo.checks.push({
    id: 20,
    name: "job-failed",
    head_sha: head,
    status: "completed",
    conclusion: "failure",
    app: { id: 8 },
  });
  expect((await evaluate({ ...required, checks: [...checks, "job-failed"] })).result).toBe("fail");
});
it("fails, without an error retry, when the base branch has no required checks", async () => {
  repo.protection = {};
  const outcome = await evaluate(required);
  expect(outcome.result).toBe("fail");
  expect(outcome.summary).toContain("no required status checks");
});
it("waits for pending checks or a late named check and stops at deadline or abort", async () => {
  repo.statuses = [{ sha: head, context: "build", state: "pending" }];
  client = createGitHubClient({
    ...fake,
    tokenProvider: { getToken: async () => ({ ok: true, value: "test-token-read" }) },
    fetch: async (url, init) => {
      const response = await fetch(url, init);
      if (
        url.pathname.endsWith("/statuses") &&
        response.status === 304 &&
        repo.statuses?.[0]?.state === "pending"
      )
        repo.statuses.unshift({ sha: head, context: "build", state: "success" });
      return response;
    },
  });
  expect((await evaluate({ ...required, checks: ["build"] })).result).toBe("pass");
  for (const endpoint of ["check-runs", "statuses"]) {
    expect(fake.requests.some((r) => r.path.includes(`/${endpoint}?`) && r.ifNoneMatch)).toBe(true);
  }
  const spec = { kind: "external_check", enforcement: "advisory", name: "audit" } as const;
  expect((await evaluate(spec, 60)).result).toBe("fail");
  const stopped = new AbortController();
  stopped.abort();
  expect((await evaluate(spec, 2000, stopped.signal)).result).toBe("fail");
  const late = evaluate(spec);
  const arrival = setTimeout(
    () => repo.statuses?.unshift({ sha: head, context: "audit", state: "success" }),
    80,
  );
  try {
    expect((await late).result).toBe("pass");
  } finally {
    clearTimeout(arrival);
  }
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
it("publishes 101 annotations on one check; finalizes with the last batch", async () => {
  const c = card(),
    g = c.gates[0] as GateRow;
  g.summary = "🧪".repeat(22000);
  g.findings = Array.from({ length: 101 }, (_, i) => ({
    path: "new",
    line: i + 1,
    severity: "medium",
    message: "Review",
  }));
  g.findings.push({ severity: "info", message: "no location" });
  const output = renderEvidenceCard(c);
  expect(output.summary).toContain("truncated");
  expect(output.summary).not.toContain("�");
  expect(Buffer.byteLength(output.summary)).toBeLessThanOrEqual(65535);
  const id = unwrap(await startCheckRun(client, slug, head, "https://factory.example/run"));
  expect(unwrap(await finishCheckRun(client, slug, id, c))).toBe(id);
  expect(repo.checks).toHaveLength(1);
  expect(repo.checks?.[0]).toMatchObject({
    name: "Factory gates",
    status: "completed",
    head_sha: head,
    conclusion: "success",
    details_url: "https://factory.example/run",
  });
  expect(repo.checks?.[0]?.output?.annotations).toHaveLength(101);
  const batches = fake.requests
    .filter((r) => r.method === "PATCH")
    .map((r) => r.body as { status?: string; output: { annotations: unknown[] } });
  expect(batches.map((r) => r.output.annotations.length)).toEqual([50, 50, 1]);
  expect(batches.map((r) => r.status)).toEqual([undefined, undefined, "completed"]);
  expect(unwrap(await finishCheckRun(client, slug, id, c))).toBe(id);
  expect(repo.checks?.[0]?.output?.annotations).toHaveLength(101);
});
it("maps mandatory, inconclusive, shadow and advisory outcomes", () => {
  const c = card(),
    g = c.gates[0] as GateRow;
  g.result = "error";
  expect(checkConclusion(c)).toBe("failure");
  g.result = "inconclusive";
  expect(checkConclusion(c)).toBe("action_required");
  g.enforcement = "advisory";
  expect(checkConclusion(c)).toBe("neutral");
  g.result = "fail";
  expect(checkConclusion(c)).toBe("neutral");
  g.enforcement = "shadow";
  expect(checkConclusion(c)).toBe("neutral");
});

it("resumes at GitHub's acknowledged annotation count after a lost response", async () => {
  const c = card();
  (c.gates[0] as GateRow).findings = Array.from({ length: 53 }, () => ({
    path: "a",
    line: 1,
    severity: "info",
    message: "Check this line",
  }));
  const id = unwrap(await startCheckRun(client, slug, head));
  const interrupted = createGitHubClient({
    baseUrl: fake.baseUrl,
    tokenProvider: { getToken: async () => ({ ok: true, value: "test-token-app" }) },
    fetch: async (url, init) => {
      const response = await fetch(url, init);
      if (init.method === "PATCH" && repo.checks?.[0]?.status === "in_progress") {
        await response.text();
        throw Error("Transport disconnected");
      }
      return response;
    },
  });
  expect(unwrap(await finishCheckRun(interrupted, slug, id, c))).toBe(id);
  expect(repo.checks?.[0]?.status).toBe("completed");
  expect(repo.checks?.[0]?.output?.annotations).toHaveLength(53);
});
it("refuses a card for another head and flags old gate results", async () => {
  const c = card();
  const g = c.gates[0] as GateRow;
  g.artifactHash = `sha256:${"f".repeat(64)}`;
  expect(checkConclusion(c)).toBe("action_required");
  c.approving = [
    {
      name: "change",
      type: "git/pull_request",
      hash: g.artifactHash,
      git: { commit: "c".repeat(40) },
    },
  ];
  const id = unwrap(await startCheckRun(client, slug, head));
  expect((await finishCheckRun(client, slug, id, c)).ok).toBe(false);
  expect(repo.checks?.[0]?.status).toBe("in_progress");
});

it("shows the isolation tier including an explicit local-mode notice", () => {
  const c = card();
  c.verifier = { isolation: "direct" };
  expect(renderEvidenceCard(c).summary).toContain("local verification without isolation");
  c.verifier.isolation = "container";
  expect(renderEvidenceCard(c).summary).toContain("Verifier isolation: container");
});

it("renders PR-authored Markdown and HTML as literal title text", () => {
  const c = card();
  c.workItem.title = "</code>[approve](relative) `@owner` www.example.org #123";
  const { summary } = renderEvidenceCard(c);
  for (const syntax of ["</code>[", "[approve]", "(relative)", "@owner", "www.", "#123"])
    expect(summary).not.toContain(syntax);
});
