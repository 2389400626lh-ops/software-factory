/**
 * The Wave 3 fixes (P1-F1) against production receipts: SQLite through the server's
 * `coreSource`, and the server's own projection of the evidence card. The review tests in
 * test/review/ prove each finding once; these cover the rest of each rule.
 */
import type { GateSpec } from "@agentrail/contracts";
import { createGitHubClient } from "@agentrail/github";
import { createFakeGitHub, type FakePR, type FakeRepo } from "@agentrail/github/testing";
import { createFakeJudgeModel } from "@agentrail/judge";
import { coreSource } from "@agentrail/server";
import { openSqlite } from "@agentrail/store";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ctx, PASS } from "../../judge/test/helpers.ts";
import {
  buildEvaluators,
  conclusionOf,
  createPullRequestVerifier,
  type FactoryConfig,
  type PullRequestVerifierDeps,
  runStateOf,
  sourceVerifyLog,
  type VerifyLog,
  verifyRunIdFor,
} from "../src/index.ts";
import { timelineFetch } from "./support.ts";

const open = (
  process.versions.bun
    ? await import("@agentrail/store/sqlite-bun")
    : await import("@agentrail/store/sqlite-node")
).open;
const target = { repo: "acme/widgets", number: 7 };
const runId = await verifyRunIdFor("github.com", target.repo, target.number);
const size = (max: number): GateSpec => ({
  kind: "builtin.diff_limits",
  enforcement: "hard_mandatory",
  max_files: max,
});
let pr: FakePR;
let seed: FakeRepo;
let forge: Awaited<ReturnType<typeof createFakeGitHub>>;
let store: Awaited<ReturnType<typeof openSqlite>>;
let source: Awaited<ReturnType<typeof coreSource>>;
let log: VerifyLog;
let timelines: Map<number, string[]>;
let warnings: string[];

beforeEach(async () => {
  pr = {
    number: target.number,
    title: "Update readme",
    user: { login: "octo", type: "User" },
    base: { ref: "main", sha: "a".repeat(40) },
    head: { ref: "topic", sha: "b".repeat(40) },
    files: [{ filename: "README.md", status: "modified", additions: 1, deletions: 0 }],
  };
  seed = { slug: target.repo, pulls: [pr], checks: [] };
  forge = await createFakeGitHub({ repos: [seed] });
  store = await openSqlite(open, ":memory:");
  source = await coreSource(store);
  log = sourceVerifyLog(source);
  timelines = new Map();
  warnings = [];
});
afterEach(async () => {
  await source.close();
  await store.close();
  await forge.close();
});

function configWith(gates: Record<string, GateSpec>): FactoryConfig {
  return {
    factory: {
      pools: { laptop: { providers: [{ type: "docker", isolation: "container" }] } },
      routing: [{ default: "laptop" }],
      intake: { sources: [{ type: "github.pull_request", workflow: "verify.pr" }] },
    },
    workflows: [
      {
        name: "verify.pr",
        version: 1,
        complete: true,
        spec: { stages: [{ id: "verify", kind: "gate", gates: Object.keys(gates) }] },
      },
    ],
    gates,
    runners: {},
  };
}

/** A verifier whose base configuration is `configs[base sha]`, or `gates` for any base. */
function verifier(
  gates: Record<string, GateSpec> | ((baseSha: string) => Record<string, GateSpec>),
  deps: Partial<PullRequestVerifierDeps> = {},
) {
  const verify = createPullRequestVerifier({
    github: createGitHubClient({
      baseUrl: forge.baseUrl,
      maxRetries: 0,
      tokenProvider: { getToken: async () => ({ ok: true, value: "test-token-f1" }) },
      fetch: timelineFetch(timelines),
    }),
    log,
    loadConfig: async (change) => ({
      ok: true,
      config: configWith(typeof gates === "function" ? gates(change.base.sha) : gates),
    }),
    onWarning: (w) => warnings.push(w),
    ...deps,
  });
  return (rerun?: string[]) =>
    verify(target, { signal: AbortSignal.timeout(10_000), ...(rerun ? { rerun } : {}) });
}

/** The evidence hash the server's projection gives the run's current card. */
async function serverHash() {
  return (await source.getRun(runId))?.evidence[0]?.evidenceHash;
}

function checkSummary(id: number | undefined) {
  const check = seed.checks?.find((c) => c.id === id);
  return String((check?.output as { summary?: string } | undefined)?.summary ?? "");
}

describe("one evidence hash for one pass (CARD-01)", () => {
  it("matches the server for gates the pass never ran, a rerun on one artifact and a satisfied pass", async () => {
    const gates: Record<string, GateSpec> = {
      size: size(1),
      review: { kind: "llm_judge", enforcement: "advisory", rubric: "rubrics/review.md" },
      title: { kind: "policy", enforcement: "advisory", pass_when: 'work.title != ""' },
    };
    pr.files.push({ filename: "CHANGES.md", status: "added", additions: 1, deletions: 0 });
    const run = verifier(gates);
    const first = await run();
    if (!first.ok || first.value.status !== "verified") throw new Error("expected verified");
    expect(first.value.outcome).toBe("failed");
    // The judge never ran (a mandatory gate failed): a "Not run" row on both sides.
    const card = (await source.getRun(runId))?.evidence[0];
    expect(card?.gates.find((g) => g.name === "review")?.summary).toBe("Not run");
    expect(checkSummary(first.value.checkRunId)).toContain(String(await serverHash()));

    // A rerun over the same artifact, which the projection folds into the same card.
    const again = await run([]);
    if (!again.ok || again.value.status !== "verified") throw new Error("expected verified");
    expect(checkSummary(again.value.checkRunId)).toContain(String(await serverHash()));

    // A new head where every mandatory gate passes; the unconfigured judge is an advisory error.
    pr.files.pop();
    pr.head = { ...pr.head, sha: "c".repeat(40) };
    const satisfied = await run();
    if (!satisfied.ok || satisfied.value.status !== "verified")
      throw new Error("expected verified");
    expect(satisfied.value.outcome).toBe("satisfied");
    const checkRunId = satisfied.value.checkRunId;
    expect(checkSummary(checkRunId)).toContain(String(await serverHash()));
    expect(seed.checks?.find((c) => c.id === checkRunId)?.conclusion).toBe("neutral");
  });
});

describe("a completed pass's owed work is finished by the next verification (VER-01, VER-03)", () => {
  it("records the interrupted pass's stage outcome once, even after the head moved on", async () => {
    const interrupted = verifier(
      { size: size(5) },
      {
        log: {
          runEvents: log.runEvents,
          async append(facts) {
            if (facts.some((f) => f.type === "stage.completed")) throw new Error("interrupted");
            await log.append(facts);
          },
        },
      },
    );
    expect(await interrupted()).toMatchObject({ ok: false });
    const [first] = runStateOf(await log.runEvents(runId)).history;
    // A push while the process was down: the next verification is of another head.
    pr.head = { ...pr.head, sha: "c".repeat(40) };
    expect(await verifier({ size: size(5) })()).toMatchObject({ value: { status: "verified" } });
    const events = await log.runEvents(runId);
    const completed = events.flatMap((e) =>
      e.type === "stage.completed" ? [e.payload.stage.attempt] : [],
    );
    expect(completed).toEqual([first?.stage.attempt, (first?.stage.attempt ?? 0) + 1]);
    expect(runStateOf(events).history.every((p) => p.settled && p.stageCompleted)).toBe(true);
    // The first head's check run stays in progress until that head is verified again: its card
    // needs that head's file list, which only a read of the PR at that head gives. (GitHub shows
    // a PR's checks for its current head, so the PR itself isn't held up.)
    expect(seed.checks?.map((c) => c.status)).toEqual(["in_progress", "completed"]);
    pr.head = { ...pr.head, sha: "b".repeat(40) };
    expect(await verifier({ size: size(5) })()).toMatchObject({
      value: { reason: "already_verified" },
    });
    expect(seed.checks?.map((c) => c.status)).toEqual(["completed", "completed"]);
  });

  it("moves the server's current card back with the head", async () => {
    const run = verifier({ size: size(5) });
    const a = await run();
    pr.head = { ...pr.head, sha: "c".repeat(40) };
    const b = await run();
    if (!a.ok || !b.ok || a.value.status !== "verified" || b.value.status !== "verified")
      throw new Error("expected verified");
    expect((await source.getRun(runId))?.run.artifact?.hash).toBe(b.value.artifactHash);
    pr.head = { ...pr.head, sha: "b".repeat(40) };
    expect(await run()).toMatchObject({ value: { reason: "already_verified" } });
    expect((await source.getRun(runId))?.run.artifact?.hash).toBe(a.value.artifactHash);
    expect(runStateOf(await log.runEvents(runId)).current).toBe(a.value.artifactHash);
  });
});

describe("a pass answers only for the inputs it ran on (GATE-01)", () => {
  it("verifies again, without a rerun, when the title, a label or the base configuration changes", async () => {
    const policy: GateSpec = {
      kind: "policy",
      enforcement: "hard_mandatory",
      pass_when: 'work.title == "Update README"',
    };
    let gates: Record<string, GateSpec> = { title: policy };
    const run = verifier(() => gates);
    expect(await run()).toMatchObject({ value: { status: "verified", outcome: "failed" } });
    expect(await run()).toMatchObject({ value: { reason: "already_verified" } });
    pr.title = "Update README";
    expect(await run()).toMatchObject({ value: { status: "verified", outcome: "satisfied" } });
    const statuses = (await log.runEvents(runId)).filter((e) => e.type === "run.status_changed");
    expect(statuses.at(-2)?.payload).toMatchObject({ to: "verifying", reason: "inputs_changed" });
    expect(runStateOf(await log.runEvents(runId)).status).toBe("awaiting_approval");
    pr.labels = ["urgent"];
    expect(await run()).toMatchObject({ value: { status: "verified" } });
    gates = { title: policy, size: size(5) };
    expect(await run()).toMatchObject({ value: { status: "verified" } });
    expect(await run()).toMatchObject({ value: { reason: "already_verified" } });
  });
});

describe("a new base is a new artifact version (INR-01)", () => {
  it("verifies a retargeted PR under the new base's gates, with the run in each check's external_id", async () => {
    pr.files.push({ filename: "CHANGES.md", status: "added", additions: 1, deletions: 0 });
    const run = verifier((base) => ({ size: size(base === "a".repeat(40) ? 5 : 1) }));
    const first = await run();
    if (!first.ok || first.value.status !== "verified") throw new Error("expected verified");
    expect(first.value.outcome).toBe("satisfied");

    // Retargeted: same head commit, a stricter base.
    pr.base = { ref: "release", sha: "d".repeat(40) };
    const moved = await run();
    if (!moved.ok || moved.value.status !== "verified") throw new Error("expected verified");
    expect(moved.value.headSha).toBe(first.value.headSha);
    expect(moved.value.artifactHash).not.toBe(first.value.artifactHash);
    expect(moved.value.outcome).toBe("failed");
    expect(runStateOf(await log.runEvents(runId)).status).toBe("blocked");
    expect(
      seed.checks?.map((c) => [c.head_sha, (c as { external_id?: string }).external_id]),
    ).toEqual([
      [pr.head.sha, first.value.passId],
      [pr.head.sha, moved.value.passId],
    ]);
    expect(first.value.passId.startsWith(`${runId}.`)).toBe(true);

    // Back to the first base: its pass answers again. The commit's newest check is the other
    // base's, so the first pass's card is published on a fresh check run.
    pr.base = { ref: "main", sha: "a".repeat(40) };
    const back = await run();
    expect(back).toMatchObject({
      ok: true,
      value: { status: "skipped", reason: "already_verified" },
    });
    expect(runStateOf(await log.runEvents(runId)).status).toBe("awaiting_approval");
    expect(seed.checks?.length).toBe(3);
    expect(seed.checks?.[2]).toMatchObject({
      external_id: first.value.passId,
      status: "completed",
      conclusion: "success",
    });
    // And once more, nothing new.
    await run();
    expect(seed.checks?.length).toBe(3);
    expect(warnings).toEqual([]);
  });
});

describe("one run per open period (VER-05, INR-03)", () => {
  it("counts reopens on the timeline: a reopened PR gets the next period's run", async () => {
    const run = verifier({ size: size(5) });
    const first = await run();
    expect(first).toMatchObject({ ok: true, value: { runId, status: "verified" } });
    timelines.set(target.number, ["closed", "reopened"]);
    pr.head = { ...pr.head, sha: "e".repeat(40) };
    const second = await run();
    const reopened = await verifyRunIdFor("github.com", target.repo, target.number, 1);
    expect(second).toMatchObject({ ok: true, value: { runId: reopened, status: "verified" } });
    // The first period's run is untouched; the work item is the same.
    if (
      !first.ok ||
      !second.ok ||
      first.value.status !== "verified" ||
      second.value.status !== "verified"
    )
      throw new Error("expected verified");
    expect(second.value.workItemId).toBe(first.value.workItemId);
    expect(runStateOf(await log.runEvents(runId)).history).toHaveLength(1);
    expect(warnings).toEqual([]);
  });

  it("fails rather than guessing when the timeline can't be read", async () => {
    const verify = createPullRequestVerifier({
      github: createGitHubClient({
        baseUrl: forge.baseUrl,
        maxRetries: 0,
        tokenProvider: { getToken: async () => ({ ok: true, value: "test-token-f1" }) },
        fetch: async (url, init) =>
          url.pathname.endsWith("/timeline")
            ? new Response(JSON.stringify({ message: "Server Error" }), { status: 502 })
            : fetch(url, init),
      }),
      log,
      loadConfig: async () => ({ ok: true, config: configWith({ size: size(5) }) }),
    });
    const result = await verify(target, { signal: AbortSignal.timeout(10_000) });
    expect(result).toMatchObject({ ok: false, error: expect.stringContaining("timeline") });
    expect(await log.runEvents(runId)).toEqual([]);
  });
});

describe("one verification of a run at a time (VER-07)", () => {
  it("serializes overlapping calls on one verifier: one pass, one check run", async () => {
    const run = verifier({ size: size(5) });
    const results = await Promise.all([run(), run(), run()]);
    const verified = results.filter((r) => r.ok && r.value.status === "verified");
    expect(verified).toHaveLength(1);
    expect(results.filter((r) => r.ok && r.value.status === "skipped")).toHaveLength(2);
    expect(seed.checks).toHaveLength(1);
    expect(runStateOf(await log.runEvents(runId)).history).toHaveLength(1);
  });
});

describe("the forge conclusion follows enforcement (CARD-02)", () => {
  const row = (enforcement: string, result?: string, state = "done") =>
    ({
      name: `g_${enforcement}`,
      kind: "policy",
      enforcement,
      state,
      ...(result ? { result } : {}),
      artifactHash: `sha256:${"a".repeat(64)}`,
    }) as Parameters<typeof conclusionOf>[1][number];
  it("blocks only on what blocks the pass", () => {
    expect(conclusionOf("failed", [row("hard_mandatory", "fail")])).toBe("failure");
    expect(conclusionOf("error", [row("soft_mandatory", "error")])).toBe("failure");
    expect(conclusionOf("inconclusive", [row("hard_mandatory", "inconclusive")])).toBe(
      "action_required",
    );
    expect(
      conclusionOf("satisfied", [row("hard_mandatory", "pass"), row("advisory", "inconclusive")]),
    ).toBe("neutral");
    expect(conclusionOf("satisfied", [row("hard_mandatory", "pass"), row("shadow", "fail")])).toBe(
      "success",
    );
    expect(conclusionOf("satisfied", [row("soft_mandatory", "waived")])).toBe("success");
    expect(conclusionOf("satisfied", [row("shadow", "pass")])).toBe("neutral");
  });
});

describe("the judge's pass_when (JDG-01)", () => {
  const github = createGitHubClient({
    baseUrl: "https://forge.example.test",
    tokenProvider: { getToken: async () => ({ ok: true, value: "test-token-f1" }) },
    fetch: async () => {
      throw new Error("unexpected request");
    },
  });
  const judgeOf = (model: ReturnType<typeof createFakeJudgeModel>) => {
    const found = buildEvaluators({
      github,
      judge: { catalog: [{ vendor: "openai", model: "reviewer" }], model },
    }).find((e) => e.kinds.includes("llm_judge"));
    if (!found) throw new Error("missing judge");
    return found;
  };

  it("reads the judge's output: verdict, confidence and findings", async () => {
    const model = createFakeJudgeModel(() => PASS);
    expect(
      await judgeOf(model).evaluate(ctx({ spec: { pass_when: "confidence >= 0.95" } })),
    ).toMatchObject({ result: "fail" });
    expect(
      await judgeOf(model).evaluate(
        ctx({ spec: { pass_when: 'verdict == "pass" && size(findings) == 0' } }),
      ),
    ).toMatchObject({ result: "pass" });
  });

  it("refuses a pass_when that doesn't compile before it calls a model", async () => {
    const model = createFakeJudgeModel(() => PASS);
    const result = await judgeOf(model).evaluate(ctx({ spec: { pass_when: "confidence >>> 1" } }));
    expect(result).toMatchObject({ result: "error", summary: expect.stringContaining("compile") });
    expect(model.requests).toHaveLength(0);
  });
});
