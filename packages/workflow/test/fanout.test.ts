/**
 * Fanout (P2-37): independent, blackboard and partitioned fanouts through the real engine and
 * scheduler with the scripted executor, gates and integrator, on the fixture's fake clock. Every
 * test ends by checking that every event is a valid catalog event and that a replay of the log
 * gives the stored projections.
 */
import type { FactoryEvent } from "@agentrail/contracts";
import { describe, expect, it } from "vitest";
import {
  type AgentScript,
  type ChangeStats,
  type FactoryDocument,
  type GateScript,
  type IntegrateScript,
  scriptedIntegrator,
} from "../src/index.ts";
import { compileWith, type Harness, requester, setup } from "./fixture.ts";

const ofType = <T extends FactoryEvent["type"]>(events: FactoryEvent[], type: T) =>
  events.filter((e): e is Extract<FactoryEvent, { type: T }> => e.type === type);

/** A fanout `generate`, then a review of the change it keeps and its merge. */
function fanoutFlow(fanout: Record<string, unknown>, spec: Record<string, unknown> = {}) {
  return {
    file: ".factory/workflows/fanout.yaml",
    data: {
      apiVersion: "factory/v1beta1",
      kind: "WorkflowTemplate",
      metadata: { name: "acme.fanout", version: 1 },
      spec: {
        artifacts: { change: { type: "git/change" } },
        stages: [
          {
            id: "generate",
            kind: "fanout",
            stage: {
              kind: "agent",
              agent: "implementer",
              permissions: "workspace_write",
              outputs: ["change"],
            },
            ...fanout,
          },
          { id: "review", kind: "approval", policy: "review" },
          { id: "merge", kind: "effect", effector: "github.merge_pull_request", input: "change" },
        ],
        approvals: { review: { approvers: { static: ["user:reviewer"] }, binds_to: "change" } },
        gates: {
          tests: { kind: "command", run: "bun test", enforcement: "hard_mandatory" },
          quick_bench: { kind: "command", run: "bun bench", enforcement: "advisory" },
          judge: { kind: "llm_judge", rubric: "rubrics/change.md", enforcement: "advisory" },
        },
        ...spec,
      },
    },
  } satisfies FactoryDocument;
}

type Options = {
  fanout: Record<string, unknown>;
  gates?: Record<string, GateScript[]>;
  agents?: Record<string, AgentScript[]>;
  integrations?: IntegrateScript[];
  /** The paths each branch's change touches, by branch (default `src/<branch>.ts`). */
  paths?: Record<string, string[]>;
  summaries?: Record<string, string>;
};

async function start(o: Options) {
  const factory = await compileWith([fanoutFlow(o.fanout)]);
  const integrator = scriptedIntegrator(o.integrations);
  const t = await setup({
    factory,
    specsFrom: "acme.fanout",
    ...(o.gates ? { gatesByStage: o.gates } : {}),
    ...(o.agents ? { agents: o.agents } : {}),
    ...(o.summaries ? { summaries: o.summaries } : {}),
    scheduler: { integrator },
    engine: {
      // Each branch's change touches its own paths: the partitions' check and `diff.*` read it.
      describeChange: async (git): Promise<ChangeStats> => {
        const branch = /\/(b[1-9][0-9]*)$/.exec(git.ref)?.[1];
        const paths = (branch === undefined ? undefined : o.paths?.[branch]) ?? [
          `src/${branch ?? "merge"}.ts`,
        ];
        return { paths, linesChanged: 10 * paths.length, filesChanged: paths.length };
      },
    },
  });
  const runId = await t.submit({ workflow: "acme.fanout" });
  await t.drain();
  return { t, runId, integrator };
}

async function checked(t: Harness) {
  const replay = await t.checkLog();
  expect(replay.matches).toBe(true);
  expect(replay.differing).toEqual([]);
}

const metric = (speedup: number): GateScript => ({
  outcome: "satisfied",
  metrics: { quick_bench: { speedup } },
});

describe("fanout: width and best_by", () => {
  it("runs three branches in parallel, disqualifies one, keeps the best, and merges it", async () => {
    const { t, runId } = await start({
      fanout: {
        width: 3,
        gates: ["tests", "quick_bench"],
        select: { strategy: "best_by", by: "quick_bench.speedup" },
      },
      gates: {
        "generate.b1": [metric(1.21)],
        "generate.b2": [metric(1.34)],
        "generate.b3": [{ outcome: "failed", gate: "tests" }],
      },
      summaries: { "generate.b2": "Arena allocator for row buffers" },
    });
    const events = await t.events(runId);
    const started = ofType(events, "fanout.started");
    expect(started).toHaveLength(1);
    expect(started[0]?.payload).toEqual({
      runId,
      stage: { id: "generate", attempt: 1 },
      share: "none",
      branches: [1, 2, 3].map((n) => ({ branch: `b${n}`, gitBranch: `factory/${runId}/b${n}` })),
    });
    // One attempt per branch, each on its own branch and its own lease.
    const requests = t.executor.requests;
    expect(requests.map((r) => [r.stage.branch, r.pushRef]).sort()).toEqual(
      [1, 2, 3].map((n) => [`b${n}`, `refs/heads/factory/${runId}/b${n}`]),
    );
    const leases = ofType(events, "lease.granted").map((e) => e.payload);
    expect(new Set(leases.map((l) => l.leaseId)).size).toBe(3);
    expect(leases.map((l) => l.stage.branch).sort()).toEqual(["b1", "b2", "b3"]);
    for (const l of leases) expect(l.leaseId).toContain(`:generate.${l.stage.branch}:1:`);
    // Every branch's pass ran the fanout's gates on that branch's change.
    expect(t.gates.requests.map((r) => [r.stage.branch, r.gates]).sort()).toEqual([
      ["b1", ["tests", "quick_bench"]],
      ["b2", ["tests", "quick_bench"]],
      ["b3", ["tests", "quick_bench"]],
    ]);
    const completed = ofType(events, "fanout.branch_completed").map((e) => e.payload);
    expect(completed.map((c) => [c.branch, c.outcome]).sort()).toEqual([
      ["b1", "candidate"],
      ["b2", "candidate"],
      ["b3", "disqualified"],
    ]);
    expect(completed.find((c) => c.branch === "b3")?.disqualifiedBy).toBe("tests");
    expect(completed.find((c) => c.branch === "b2")?.metrics).toMatchObject({
      "quick_bench.speedup": 1.34,
      "diff.lines": 10,
    });
    const selected = ofType(events, "fanout.selected")[0]?.payload;
    const b2 = completed.find((c) => c.branch === "b2");
    expect(selected).toMatchObject({
      strategy: "best_by",
      objectives: ["quick_bench.speedup"],
      kept: [{ branch: "b2", artifactHash: b2?.artifactHash }],
      dropped: [
        { branch: "b1", reason: "not_selected" },
        { branch: "b3", reason: "disqualified" },
      ],
    });
    // The kept branch's change is the run's: the approval binds to it and the merge applies it.
    let v = await t.view(runId);
    expect(v.artifacts.change).toMatchObject({
      hash: b2?.artifactHash,
      stage: { id: "generate", attempt: 1 },
      git: { branch: `factory/${runId}/b2` },
    });
    expect(v.current).toMatchObject({ kind: "approval", stage: { id: "review" } });
    expect(v.fanout?.branches.map((b) => [b.branch, b.kept ?? false, b.dropped])).toEqual([
      ["b1", false, "not_selected"],
      ["b2", true, undefined],
      ["b3", false, "disqualified"],
    ]);
    const approval = v.approvals[v.current.kind === "approval" ? (v.current.approvalId ?? "") : ""];
    expect(approval?.bindsTo).toEqual([{ name: "change", hash: b2?.artifactHash }]);
    expect((await t.decide(runId, "approve")).ok).toBe(true);
    await t.drain();
    v = await t.view(runId);
    expect(v.status).toBe("succeeded");
    expect(
      t.effectors.calls.find((c) => c.effect === "github.merge_pull_request")?.change,
    ).toMatchObject({ hash: b2?.artifactHash, git: { ref: `refs/heads/factory/${runId}/b2` } });
    // Spend counts every branch's attempt.
    expect(v.usage).toHaveLength(3);
    await checked(t);
  });

  it("gives a failed branch one more attempt, and fails it after that", async () => {
    const { t, runId } = await start({
      fanout: {
        width: 2,
        gates: ["tests", "quick_bench"],
        select: { strategy: "best_by", by: "-quick_bench.speedup" },
      },
      agents: {
        "generate.b1": [
          { fail: "the sandbox died", retryable: true },
          { fail: "the sandbox died again", retryable: true },
        ],
      },
      gates: { "generate.b2": [metric(1.1)] },
    });
    const events = await t.events(runId);
    const retries = ofType(events, "stage.retry_scheduled").map((e) => e.payload.stage);
    expect(retries).toEqual([{ id: "generate", attempt: 2, branch: "b1" }]);
    const completed = ofType(events, "fanout.branch_completed").map((e) => e.payload);
    expect(completed.find((c) => c.branch === "b1")).toMatchObject({
      outcome: "failed",
      stage: { id: "generate", attempt: 2, branch: "b1" },
      summary: "the sandbox died again",
    });
    expect(ofType(events, "fanout.selected")[0]?.payload).toMatchObject({
      kept: [{ branch: "b2" }],
      dropped: [{ branch: "b1", reason: "failed" }],
    });
    // b1's second attempt had a lease of its own, with its own id.
    const b1 = ofType(events, "lease.granted").filter((e) => e.payload.stage.branch === "b1");
    expect(b1.map((e) => e.payload.leaseId.split(":").slice(1, 3).join(":"))).toEqual([
      "generate.b1:1",
      "generate.b1:2",
    ]);
    await checked(t);
  });

  it("blocks when no branch is a candidate, and a retry runs the fanout again", async () => {
    const { t, runId } = await start({
      fanout: { width: 2, gates: ["tests"], select: { strategy: "best_by", by: "tests.passed" } },
      gates: {
        "generate.b1": [{ outcome: "failed", gate: "tests" }, "satisfied"],
        "generate.b2": [{ outcome: "error", gate: "tests" }, "satisfied"],
      },
    });
    let v = await t.view(runId);
    expect(v.status).toBe("blocked");
    expect(v.current).toMatchObject({ kind: "blocked", reason: "policy_denied" });
    expect(v.reason).toBe("policy_denied");
    const r = await t.act(runId, { kind: "retry" }, requester);
    expect(r.ok).toBe(true);
    await t.drain();
    const events = await t.events(runId);
    const attempts = ofType(events, "fanout.started").map((e) => e.payload.stage.attempt);
    expect(attempts).toEqual([1, 2]);
    // The branches' attempts go on counting across the fanout's attempts.
    const second = ofType(events, "lease.granted")
      .filter((e) => e.payload.stage.attempt === 2)
      .map((e) => e.payload.stage.branch)
      .sort();
    expect(second).toEqual(["b1", "b2"]);
    v = await t.view(runId);
    expect(v.current).toMatchObject({ kind: "approval" });
    await checked(t);
  });

  it("cancels every branch still running, and selects nothing", async () => {
    const factory = await compileWith([
      fanoutFlow({ width: 2, select: { strategy: "best_by", by: "diff.lines" } }),
    ]);
    const t = await setup({ factory, agents: { generate: ["hang", "hang"] } });
    const runId = await t.submit({ workflow: "acme.fanout" });
    const cancel = (async () => {
      // Both branches hold their leases, then the requester cancels.
      for (let i = 0; i < 50; i++) {
        await t.scheduler.tick();
        const v = await t.view(runId);
        if (v.fanout?.branches.every((b) => b.phase === "leased")) break;
      }
      return t.act(runId, { kind: "cancel", reason: "Not needed any more." }, requester);
    })();
    expect((await cancel).ok).toBe(true);
    await t.drain();
    const events = await t.events(runId);
    const v = await t.view(runId);
    expect(v.status).toBe("canceled");
    expect(ofType(events, "fanout.branch_completed").map((e) => e.payload.outcome)).toEqual([
      "canceled",
      "canceled",
    ]);
    expect(ofType(events, "fanout.selected")).toHaveLength(0);
    expect(ofType(events, "lease.released").every((e) => e.payload.reason === "canceled")).toBe(
      true,
    );
    await checked(t);
  });
});

describe("fanout: judge and person", () => {
  it("keeps the branch the judge rates best", async () => {
    const judged = (result: "pass" | "fail", confidence: number): GateScript => ({
      outcome: "satisfied",
      judge: { judge: { result, confidence } },
    });
    const { t, runId } = await start({
      fanout: { width: 3, gates: ["tests"], select: { strategy: "judge", judge: "judge" } },
      gates: {
        "generate.b1": [judged("pass", 0.6)],
        "generate.b2": [judged("pass", 0.9)],
        "generate.b3": [judged("fail", 0.95)],
      },
    });
    const events = await t.events(runId);
    // The judge runs in every branch's pass, after the fanout's own gates.
    expect(t.gates.requests.every((r) => r.gates.join() === "tests,judge")).toBe(true);
    expect(ofType(events, "fanout.selected")[0]?.payload).toMatchObject({
      strategy: "judge",
      objectives: ["judge"],
      kept: [{ branch: "b2", metrics: { "judge.confidence": 0.9 } }],
    });
    await checked(t);
  });

  it("asks a person which branch to keep, refuses an answer that names none, and keeps the pick", async () => {
    const { t, runId } = await start({
      fanout: { width: 2, select: { strategy: "human" } },
      summaries: { "generate.b1": "Memoize the tokenizer", "generate.b2": "SIMD scan" },
    });
    let v = await t.view(runId);
    expect(v.status).toBe("awaiting_input");
    expect(v.current.kind).toBe("question");
    const q = v.current.kind === "question" ? v.current : undefined;
    expect(q?.options).toEqual([
      "b1: Memoize the tokenizer (diff.lines 10, diff.files 1)",
      "b2: SIMD scan (diff.lines 10, diff.files 1)",
    ]);
    const wrong = await t.act(
      runId,
      { kind: "answer", questionId: q?.questionId ?? "", text: "the second one" },
      requester,
    );
    expect(wrong).toMatchObject({ ok: false, error: { code: "invalid_decision" } });
    const right = await t.act(
      runId,
      { kind: "answer", questionId: q?.questionId ?? "", text: q?.options?.[1] ?? "" },
      requester,
    );
    expect(right.ok).toBe(true);
    await t.drain();
    const events = await t.events(runId);
    expect(ofType(events, "fanout.selected")[0]?.payload).toMatchObject({
      strategy: "human",
      kept: [{ branch: "b2" }],
      dropped: [{ branch: "b1", reason: "not_selected" }],
    });
    v = await t.view(runId);
    expect(v.artifacts.change?.git?.branch).toBe(`factory/${runId}/b2`);
    expect(v.current.kind).toBe("approval");
    await checked(t);
  });
});

describe("fanout: partitions and integrate", () => {
  const partitioned = {
    partitions: [
      { id: "frontend", paths: ["web/**"], task: "The settings page." },
      { id: "backend", paths: ["api/**"] },
    ],
    gates: ["tests"],
    integrate: { gates: ["tests"] },
  };

  it("merges the partitions' branches and runs the gates again on the merge", async () => {
    const { t, runId, integrator } = await start({
      fanout: partitioned,
      paths: { b1: ["web/settings.tsx"], b2: ["api/settings.ts", "api/schema.ts"] },
    });
    const events = await t.events(runId);
    expect(ofType(events, "fanout.started")[0]?.payload.branches).toEqual([
      { branch: "b1", gitBranch: `factory/${runId}/b1`, partition: "frontend" },
      { branch: "b2", gitBranch: `factory/${runId}/b2`, partition: "backend" },
    ]);
    // Each branch was told its slice.
    const brief = t.executor.requests
      .find((r) => r.stage.branch === "b1")
      ?.inputs.find((i) => i.name === "fanout_partition");
    expect(brief?.type).toBe("fanout/partition");
    const text = new TextDecoder().decode((await t.blobs.get(brief?.hash ?? ""))?.content);
    expect(text).toContain("Change only paths matching:\n- web/**");
    expect(text).toContain("The settings page.");
    expect(text).toContain("- backend: api/**");
    // The merge was asked for with both branches, in partition order, onto the fanout's ref.
    expect(integrator.requests).toHaveLength(1);
    expect(integrator.requests[0]).toMatchObject({
      runId,
      stage: { id: "generate", attempt: 1 },
      targetRef: `refs/heads/factory/${runId}/generate`,
      output: "change",
      branches: [
        { branch: "b1", partition: "frontend" },
        { branch: "b2", partition: "backend" },
      ],
    });
    const integrated = ofType(events, "fanout.integrated")[0]?.payload;
    expect(integrated).toMatchObject({ outcome: "merged", branches: ["b1", "b2"] });
    // The gates ran again, on the merged change, as the fanout's own pass.
    const merged = t.gates.requests.find((r) => r.stage.branch === undefined);
    expect(merged).toMatchObject({
      stage: { id: "generate", attempt: 1 },
      gates: ["tests"],
      change: {
        hash: integrated?.artifactHash,
        git: { ref: `refs/heads/factory/${runId}/generate` },
      },
    });
    const v = await t.view(runId);
    expect(v.artifacts.change?.hash).toBe(integrated?.artifactHash);
    expect(v.current.kind).toBe("approval");
    expect(ofType(events, "fanout.selected")).toHaveLength(0);
    await checked(t);
  });

  it("disqualifies a branch that changed paths outside its partition", async () => {
    const { t, runId, integrator } = await start({
      fanout: partitioned,
      paths: { b1: ["web/settings.tsx", "api/schema.ts"], b2: ["api/settings.ts"] },
    });
    const events = await t.events(runId);
    expect(
      ofType(events, "fanout.branch_completed").find((e) => e.payload.branch === "b1")?.payload,
    ).toMatchObject({
      outcome: "disqualified",
      disqualifiedBy: "partition_paths",
      summary: "Changed api/schema.ts, outside partition frontend.",
    });
    const v = await t.view(runId);
    expect(v.current).toMatchObject({ kind: "blocked", reason: "policy_denied" });
    expect(integrator.requests).toHaveLength(0);
    await checked(t);
  });

  it("blocks on a conflict, naming the paths (as policy_denied: the catalog's conflict names another run)", async () => {
    const { t, runId } = await start({
      fanout: partitioned,
      paths: { b1: ["web/a.ts"], b2: ["api/b.ts"] },
      integrations: [{ conflict: ["api/schema.ts"] }],
    });
    const events = await t.events(runId);
    expect(ofType(events, "fanout.integrated")[0]?.payload).toEqual({
      runId,
      stage: { id: "generate", attempt: 1 },
      outcome: "conflict",
      branches: ["b1", "b2"],
      conflictPaths: ["api/schema.ts"],
    });
    const blocked = ofType(events, "run.status_changed").at(-1)?.payload;
    expect(blocked).toMatchObject({
      to: "blocked",
      reason: "policy_denied",
      blocked: { paths: ["api/schema.ts"] },
    });
    expect(blocked?.detail).toContain("conflict in api/schema.ts");
    await checked(t);
  });

  it("tries a merge that couldn't run again, after a wait", async () => {
    const { t, runId, integrator } = await start({
      fanout: { ...partitioned, integrate: { gates: ["tests"], on_conflict: "fail" } },
      paths: { b1: ["web/a.ts"], b2: ["api/b.ts"] },
      integrations: ["unavailable", "merged"],
    });
    expect(integrator.requests).toHaveLength(1);
    expect((await t.view(runId)).current.kind).toBe("fanout");
    t.clock.now += 30_000;
    await t.drain();
    expect(integrator.requests).toHaveLength(2);
    expect(integrator.requests[1]?.integrationId).toBe(`${runId}:integrate:generate:1:2`);
    expect((await t.view(runId)).current.kind).toBe("approval");
    await checked(t);
  });
});

describe("fanout: blackboard", () => {
  it("lets a running branch append notes over the revision it read, and shows them to later attempts", async () => {
    const factory = await compileWith([
      fanoutFlow({
        width: 2,
        share: "blackboard",
        select: { strategy: "best_by", by: "diff.lines" },
      }),
    ]);
    const t = await setup({ factory, agents: { "generate.b1": ["hang"] } });
    const runId = await t.submit({ workflow: "acme.fanout" });
    for (let i = 0; i < 50; i++) {
      await t.scheduler.tick();
      const v = await t.view(runId);
      if (v.fanout?.branches[0]?.phase === "leased" && v.fanout.branches[1]?.phase === "done")
        break;
    }
    const v = await t.view(runId);
    const b1 = v.fanout?.branches[0];
    expect(b1?.phase).toBe("leased");
    // b1's first request carried the (empty) blackboard.
    const board = t.executor.requests
      .find((r) => r.stage.branch === "b1")
      ?.inputs.find((i) => i.name === "fanout_blackboard");
    expect(board?.type).toBe("fanout/blackboard");
    const record = await t.scheduler.workers.lease(b1?.lease?.leaseId ?? "");
    const fence = record?.fence;
    if (!fence) throw new Error("no fence");
    expect(fence.stream).toBe(`run:${runId}/b1`);
    const first = await t.scheduler.workers.blackboard.append("worker-1", fence, {
      text: "Memoizing breaks on multi-byte quotes; don't retry.",
    });
    expect(first.ok).toBe(true);
    const digest = first.ok ? first.value.digest : "";
    // A write over a revision the writer didn't read is refused.
    const stale = await t.scheduler.workers.blackboard.append("worker-1", fence, {
      text: "Profile: 61% of time in quote scanning.",
    });
    expect(stale).toMatchObject({ ok: false, error: { code: "invalid_report" } });
    const second = await t.scheduler.workers.blackboard.append("worker-1", fence, {
      text: "Profile: 61% of time in quote scanning.",
      previousDigest: digest,
    });
    expect(second.ok).toBe(true);
    // A retry of the same note lands once.
    const again = await t.scheduler.workers.blackboard.append("worker-1", fence, {
      text: "Profile: 61% of time in quote scanning.",
      previousDigest: digest,
    });
    expect(again).toEqual(second);
    const read = await t.scheduler.workers.blackboard.read("worker-1", fence);
    expect(read.ok && read.value.notes.map((n) => [n.noteId, n.branch])).toEqual([
      ["n_01", "b1"],
      ["n_02", "b1"],
    ]);
    // Another worker can't write under b1's lease.
    const other = await t.scheduler.workers.blackboard.append("worker-2", fence, { text: "x" });
    expect(other).toMatchObject({ ok: false, error: { code: "not_allowed" } });
    const notes = ofType(await t.events(runId), "blackboard.note_appended").map((e) => e.payload);
    expect(notes).toHaveLength(2);
    expect(notes[1]?.previousDigest).toBe(notes[0]?.digest);
    await checked(t);
  });
});
