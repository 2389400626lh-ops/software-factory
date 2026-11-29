/**
 * The verify pipeline end to end against the fake GitHub and a local fixture repository, with the
 * real gate engine and the real (local-isolation) verifier. Docker runs in docker.test.ts.
 */
import { type FactoryEvent, validate } from "@agentrail/contracts";
import { projectLedger } from "@agentrail/ledger";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  baseConfigLoader,
  createPullRequestVerifier,
  memoryVerifyLog,
  type PullRequestVerifierDeps,
  type VerifyOutcome,
  type VerifyResult,
  verifyRunIdFor,
  workItemIdFor,
} from "../src/index.ts";
import {
  type FixtureRepo,
  factoryFiles,
  fakeGitHub,
  fakePull,
  fixtureRepo,
  parseFactoryDir,
  SLUG,
} from "./support.ts";

const signal = () => AbortSignal.timeout(60_000);
const LABEL = ["factory:verify"];

let repo: FixtureRepo;
let base: string;
beforeEach(async () => {
  repo = await fixtureRepo();
  base = await repo.commit(factoryFiles());
});
afterEach(async () => {
  await repo.dispose();
});

function verified(result: VerifyResult): Extract<VerifyOutcome, { status: "verified" }> {
  if (!result.ok) throw new Error(result.error);
  if (result.value.status !== "verified")
    throw new Error(`expected verified, got ${result.value.reason}: ${result.value.detail}`);
  return result.value;
}

function skippedReason(result: VerifyResult) {
  if (!result.ok) throw new Error(result.error);
  return result.value.status === "skipped" ? result.value.reason : result.value.status;
}

async function setup(
  prs: Parameters<typeof fakePull>[1][],
  deps: Partial<PullRequestVerifierDeps> = {},
) {
  const gh = await fakeGitHub(repo, await Promise.all(prs.map((p) => fakePull(repo, p))));
  const log = memoryVerifyLog("test");
  const warnings: string[] = [];
  const verify = createPullRequestVerifier({
    github: gh.client(),
    loadConfig: baseConfigLoader(parseFactoryDir),
    log,
    verifier: { isolation: "local" },
    onWarning: (w) => warnings.push(w),
    ...deps,
  });
  return { gh, log, verify, warnings };
}

const types = (events: readonly FactoryEvent[]) => events.map((e) => e.type);

describe("createPullRequestVerifier", () => {
  it("verifies a labeled PR: a successful check run, the lifecycle events, a ledger entry", async () => {
    const head = await repo.commit({ "src/app.txt": "two\n" });
    const { gh, log, verify, warnings } = await setup([{ number: 7, base, head, labels: LABEL }]);
    try {
      const out = verified(
        await verify({ repo: SLUG, number: 7, headSha: head }, { signal: signal() }),
      );
      expect(out.outcome).toBe("satisfied");
      expect(out.workflow).toBe("verify.pull-request");
      expect(out.runId).toBe(await verifyRunIdFor("github.com", SLUG, 7));
      expect(out.workItemId).toBe(await workItemIdFor("github.com", SLUG, 7));
      expect(out.headSha).toBe(head);
      expect(warnings).toEqual([]);

      // The evidence card is the check run.
      const check = gh.seed.checks?.find((c) => c.id === out.checkRunId);
      expect(check).toMatchObject({
        name: "Factory gates",
        head_sha: head,
        status: "completed",
        conclusion: "success",
      });
      const summary = String((check?.output as { summary?: string } | undefined)?.summary);
      for (const gate of ["protected\\_paths", "diff\\_limits", "tests"])
        expect(summary).toContain(gate);
      expect(summary).toContain(out.artifactHash);

      // The verify-only lifecycle, every event valid against the catalog.
      for (const e of log.events) expect(validate("Event", e).ok).toBe(true);
      expect(types(log.events)).toEqual([
        "work_item.created",
        "run.created",
        "artifact.recorded",
        "run.status_changed",
        "stage.started",
        "gate.pass_started",
        "gate.result_recorded",
        "gate.result_recorded",
        "gate.result_recorded",
        "gate.pass_completed",
        "stage.completed",
        "run.status_changed",
      ]);
      const [created, , , verifying] = log.events;
      expect(created?.type === "work_item.created" && created.payload.workItem.requester).toEqual({
        kind: "user",
        id: "octo-dev",
        displayName: "octo-dev",
      });
      expect(verifying?.payload).toMatchObject({
        from: "queued",
        to: "verifying",
        reason: "verify_only",
      });
      const last = log.events.at(-1);
      expect(last?.payload).toMatchObject({
        from: "verifying",
        to: "awaiting_approval",
        reason: "gates_satisfied",
      });
      const started = log.events.find((e) => e.type === "gate.pass_started");
      expect(started?.payload).toMatchObject({
        trigger: "verify_only",
        artifactHash: out.artifactHash,
      });

      // The ledger reads it as a verify-only run, pending until the PR is merged or closed.
      const [entry, ...more] = projectLedger(log.events);
      expect(more).toEqual([]);
      expect(entry).toMatchObject({
        runId: out.runId,
        verifyOnly: true,
        source: { kind: "human", login: "octo-dev" },
        outcome: { value: "pending" },
        workflow: { name: "verify.pull-request", version: 1 },
      });
      expect(validate("LedgerEntry", entry).ok).toBe(true);
    } finally {
      await gh.close();
    }
  });

  it("fails a PR that touches a protected path, and blocks the run as gate_failed", async () => {
    const head = await repo.commit({ ".github/workflows/ci.yml": "on: push\n" });
    const { gh, log, verify } = await setup([{ number: 8, base, head, labels: LABEL }]);
    try {
      const out = verified(await verify({ repo: SLUG, number: 8 }, { signal: signal() }));
      expect(out.outcome).toBe("failed");
      const check = gh.seed.checks?.find((c) => c.id === out.checkRunId);
      expect(check?.conclusion).toBe("failure");
      expect(log.events.find((e) => e.type === "gate.pass_completed")?.payload).toMatchObject({
        outcome: "failed",
        stoppedAt: "protected_paths",
      });
      expect(log.events.at(-1)?.payload).toMatchObject({
        to: "blocked",
        reason: "gate_failed",
        blocked: { gate: "protected_paths" },
        waiting: { owner: { kind: "user", id: "octo-dev" } },
      });
      // The pass stops after the static tier: the command gate never ran.
      const results = log.events.filter((e) => e.type === "gate.result_recorded");
      expect(
        results.map((e) => e.type === "gate.result_recorded" && e.payload.gate).sort(),
      ).toEqual(["diff_limits", "protected_paths"]);
    } finally {
      await gh.close();
    }
  });

  it("verifies a PR that edits .factory/ with the base's gates", async () => {
    // The head drops the tests gate, breaks the check, and widens the intake source.
    const head = await repo.commit({
      ".factory/workflows/verify.pull-request.yaml": `apiVersion: factory/v1beta1
kind: WorkflowTemplate
metadata: { name: verify.pull-request, version: 1 }
spec:
  stages: [{ id: verify, kind: gate, gates: [diff_limits] }]
  gates:
    diff_limits: { kind: builtin.diff_limits, max_files: 999, max_lines: 99999, enforcement: advisory }
`,
      ".factory/gates/protected_paths.yaml": null,
      "status.txt": "broken\n",
    });
    const { gh, log, verify } = await setup([{ number: 9, base, head, labels: LABEL }]);
    try {
      const out = verified(await verify({ repo: SLUG, number: 9 }, { signal: signal() }));
      const started = log.events.find((e) => e.type === "gate.pass_started");
      expect(started?.type === "gate.pass_started" && started.payload.gates).toEqual([
        "protected_paths",
        "diff_limits",
        "tests",
      ]);
      expect(out.outcome).toBe("failed");
      const protectedResult = log.events.find(
        (e) => e.type === "gate.result_recorded" && e.payload.gate === "protected_paths",
      );
      expect(protectedResult?.payload).toMatchObject({
        result: "fail",
        enforcement: "hard_mandatory",
      });
    } finally {
      await gh.close();
    }
  });

  it("skips an unmatched PR, a bot the source doesn't admit, a draft, a closed PR and a moved head", async () => {
    const head = await repo.commit({ "src/app.txt": "two\n" });
    const prs = [
      { number: 10, base, head },
      { number: 11, base, head, draft: true, labels: LABEL },
      { number: 12, base, head, labels: LABEL },
      { number: 13, base, head, author: { login: "agent-smith[bot]", type: "Bot" as const } },
    ];
    const { gh, log, verify } = await setup(prs);
    try {
      expect(skippedReason(await verify({ repo: SLUG, number: 10 }, { signal: signal() }))).toBe(
        "no_matching_source",
      );
      expect(skippedReason(await verify({ repo: SLUG, number: 11 }, { signal: signal() }))).toBe(
        "draft",
      );
      expect(
        skippedReason(
          await verify({ repo: SLUG, number: 12, headSha: base }, { signal: signal() }),
        ),
      ).toBe("head_moved");
      // Matched by author glob; this source admits bots.
      expect(verified(await verify({ repo: SLUG, number: 13 }, { signal: signal() })).outcome).toBe(
        "satisfied",
      );
      const closed = createPullRequestVerifier({
        github: gh.client((pr) => {
          pr.state = "closed";
          pr.merged = true;
        }),
        loadConfig: baseConfigLoader(parseFactoryDir),
        log,
        verifier: { isolation: "local" },
      });
      const result = await closed({ repo: SLUG, number: 12 }, { signal: signal() });
      expect(result).toMatchObject({ ok: true, value: { status: "skipped", reason: "closed" } });
      // Nothing but #13 was recorded.
      const runs = new Set(log.events.map((e) => e.stream));
      expect(runs).toEqual(
        new Set([
          `run:${await verifyRunIdFor("github.com", SLUG, 13)}`,
          `work_item:${await workItemIdFor("github.com", SLUG, 13)}`,
        ]),
      );
    } finally {
      await gh.close();
    }
  });

  it("rejects a bot when the source keeps ignore_bots", async () => {
    await repo.checkout(base);
    const strict = await repo.commit(
      factoryFiles({
        ".factory/factory.yaml": (factoryFiles()[".factory/factory.yaml"] as string).replace(
          "admission: { ignore_bots: false }",
          "admission: { ignore_bots: true }",
        ),
      }),
    );
    const head = await repo.commit({ "src/app.txt": "two\n" });
    const { gh, verify } = await setup([
      { number: 14, base: strict, head, author: { login: "agent-smith[bot]", type: "Bot" } },
    ]);
    try {
      const result = await verify({ repo: SLUG, number: 14 }, { signal: signal() });
      expect(result).toMatchObject({
        ok: true,
        value: { status: "skipped", reason: "admission_rejected" },
      });
    } finally {
      await gh.close();
    }
  });

  it("answers already_verified for a verified head unless rerun, and versions a new head", async () => {
    const head = await repo.commit({ "src/app.txt": "two\n" });
    const { gh, log, verify } = await setup([{ number: 15, base, head, labels: LABEL }]);
    try {
      const first = verified(await verify({ repo: SLUG, number: 15 }, { signal: signal() }));
      expect(skippedReason(await verify({ repo: SLUG, number: 15 }, { signal: signal() }))).toBe(
        "already_verified",
      );
      const again = verified(
        await verify({ repo: SLUG, number: 15 }, { signal: signal(), rerun: [] }),
      );
      expect(again.passId).not.toBe(first.passId);
      expect(again.artifactHash).toBe(first.artifactHash);
      const rerunStatus = log.events.filter((e) => e.type === "run.status_changed")[2];
      expect(rerunStatus?.payload).toMatchObject({
        from: "awaiting_approval",
        to: "verifying",
        reason: "rerun",
      });

      // A push: a new artifact version that supersedes the first, verified again.
      const next = await repo.commit({ "status.txt": "nope\n" });
      await gh.replace(await fakePull(repo, { number: 15, base, head: next, labels: LABEL }));
      const pushed = verified(await verify({ repo: SLUG, number: 15 }, { signal: signal() }));
      expect(pushed.artifactHash).not.toBe(first.artifactHash);
      expect(pushed.outcome).toBe("failed");
      const artifacts = log.events.filter(
        (e) => e.type === "artifact.recorded" && e.typeVersion === 1,
      );
      expect(
        artifacts.map((e) =>
          e.type === "artifact.recorded" && e.typeVersion === 1
            ? e.payload.manifest.supersedes
            : null,
        ),
      ).toEqual([undefined, first.artifactHash]);
      const statuses = log.events.filter((e) => e.type === "run.status_changed");
      expect(statuses.at(-2)?.payload).toMatchObject({
        from: "awaiting_approval",
        to: "verifying",
        reason: "new_artifact_version",
      });
      expect(statuses.at(-1)?.payload).toMatchObject({ to: "blocked", reason: "gate_failed" });
      expect(gh.seed.checks?.length).toBe(3);
      for (const e of log.events) expect(validate("Event", e).ok).toBe(true);
    } finally {
      await gh.close();
    }
  }, 30_000); // Three verifications with real git: 2-3 s alone, over 5 s on a loaded 2-CPU runner.

  it("skips a repository whose base has no .factory/ and reports a broken workflow as an error", async () => {
    const bare = await fixtureRepo();
    try {
      const b = await bare.commit({ "README.md": "hi\n" });
      const h = await bare.commit({ ".factory/factory.yaml": "kind: Factory\n" });
      const gh = await fakeGitHub(bare, [
        await fakePull(bare, { number: 1, base: b, head: h, labels: LABEL }),
      ]);
      try {
        const verify = createPullRequestVerifier({
          github: gh.client(),
          loadConfig: baseConfigLoader(parseFactoryDir),
          log: memoryVerifyLog(),
          verifier: { isolation: "local" },
        });
        const result = await verify({ repo: SLUG, number: 1 }, { signal: signal() });
        expect(result).toMatchObject({
          ok: true,
          value: { status: "skipped", reason: "no_matching_source" },
        });
      } finally {
        await gh.close();
      }
    } finally {
      await bare.dispose();
    }

    const broken = await repo.commit({
      ".factory/workflows/verify.pull-request.yaml": `apiVersion: factory/v1beta1
kind: WorkflowTemplate
metadata: { name: verify.pull-request, version: 1 }
spec:
  stages: [{ id: verify, kind: gate, gates: [missing_gate] }]
`,
    });
    const head = await repo.commit({ "src/app.txt": "two\n" });
    const { gh, log, verify } = await setup([{ number: 16, base: broken, head, labels: LABEL }]);
    try {
      const result = await verify({ repo: SLUG, number: 16 }, { signal: signal() });
      expect(result).toMatchObject({ ok: false });
      expect(!result.ok && result.error).toContain("missing_gate");
      expect(log.events).toEqual([]);
    } finally {
      await gh.close();
    }
  });

  it("records an advisory judge without a model as an error that doesn't block", async () => {
    const withJudge = await repo.commit({
      ".factory/workflows/verify.pull-request.yaml": `apiVersion: factory/v1beta1
kind: WorkflowTemplate
metadata: { name: verify.pull-request, version: 1 }
spec:
  stages: [{ id: verify, kind: gate, gates: [diff_limits, ai_review] }]
  gates:
    diff_limits: { kind: builtin.diff_limits, max_files: 20, max_lines: 400, enforcement: hard_mandatory }
    ai_review: { kind: llm_judge, rubric: rubrics/code.md, enforcement: advisory }
`,
    });
    const head = await repo.commit({ "src/app.txt": "two\n" });
    const { gh, log, verify } = await setup([{ number: 17, base: withJudge, head, labels: LABEL }]);
    try {
      const out = verified(await verify({ repo: SLUG, number: 17 }, { signal: signal() }));
      expect(out.outcome).toBe("satisfied");
      const judge = log.events.find(
        (e) => e.type === "gate.result_recorded" && e.payload.gate === "ai_review",
      );
      expect(judge?.payload).toMatchObject({ result: "error", enforcement: "advisory" });
      expect(gh.seed.checks?.find((c) => c.id === out.checkRunId)?.conclusion).toBe("neutral");
    } finally {
      await gh.close();
    }
  });

  it("still verifies when the check run can't be published, and says so", async () => {
    const head = await repo.commit({ "src/app.txt": "two\n" });
    const { gh, verify, warnings } = await setup([{ number: 18, base, head, labels: LABEL }]);
    try {
      gh.fake.inject({
        path: `/repos/${SLUG}/check-runs`,
        method: "POST",
        status: 403,
        message: "Resource not accessible by integration",
      });
      const out = verified(await verify({ repo: SLUG, number: 18 }, { signal: signal() }));
      expect(out.outcome).toBe("satisfied");
      expect(out.checkRunId).toBeUndefined();
      expect(warnings.join("\n")).toContain("could not start the check run");
    } finally {
      await gh.close();
    }
  });
});
