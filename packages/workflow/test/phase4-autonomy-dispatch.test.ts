import { approvalPolicies } from "@agentrail/approvals";
import { approverRunEvent, type DecisionAuthoritySnapshot } from "@agentrail/contracts";
import {
  type AutonomyPolicy,
  type AutonomyState,
  createAutonomyProjection,
} from "@agentrail/ledger";
import { advanceGeneration } from "@agentrail/server";
import { expect, it } from "vitest";
import {
  type AuditAdmission,
  createCoordinator,
  createModelWithdrawal,
  decideRun,
  digestOf,
  type EffectSubmissionFence,
  type FactoryDocument,
  foldLog,
  retainAuditDraw,
  type SchedulerOptions,
  withdrawalCatalog,
} from "../src/index.ts";
import { type Harness, reviewer, type SetupOptions, setup } from "./fixture.ts";

const workflow = "earned.review";
const effect = "github.merge_pull_request";
const hash = digestOf("test");
const policy: AutonomyPolicy = {
  scope: {
    tenantId: "t",
    teamId: "eng",
    riskTier: "low",
    taskClass: "bugfix",
    action: effect,
    policyDigest: hash,
  },
  behavior: {
    template: hash,
    agents: { dev: hash },
    profiles: { dev: hash },
    stages: { dev: { model: "m", harness: "h" } },
    rubrics: { dev: hash },
    gates: { dev: hash },
    contextRecords: {},
  },
  authorityNodes: ["local"],
  workflow,
};
const projection = createAutonomyProjection(policy, digestOf);
const snapshot: DecisionAuthoritySnapshot = {
  ...projection.initial.fence,
  mode: "auto",
  shadowPrediction: { wouldAutoApprove: true, vetoes: [] },
};
const audit = (rate = 1, auditKeyId = "test-key-1"): AuditAdmission => ({
  auditKeyId,
  key: new TextEncoder().encode("test-token-" + auditKeyId),
  resolve: () => ({
    tenantId: "t",
    teamId: "eng",
    workItemLineage: "issue-42",
    scopeKey: snapshot.scopeKey,
    rate,
  }),
});
const fence: EffectSubmissionFence = {
  submit: async () => ({ ok: true, value: { ok: true, result: {} } }),
};
function doc(twice: boolean): FactoryDocument {
  const approvals = (id: string) => [
    { id: "review" + id, kind: "approval", policy: "review" },
    { id: "apply" + id, kind: "effect", effector: effect, input: "change" },
  ];
  return {
    file: ".factory/workflows/earned.yaml",
    data: {
      apiVersion: "factory/v1beta1",
      kind: "WorkflowTemplate",
      metadata: { name: workflow, version: 1 },
      spec: {
        autonomy: { mode: "auto", scope: { tiers: ["low", "high"] } },
        artifacts: { triage: { type: "factory/triage" }, change: { type: "git/change" } },
        stages: [
          { kind: "agent", id: "triage", outputs: ["triage"] },
          { kind: "agent", id: "dev", outputs: ["change"] },
          ...approvals("1"),
          ...(twice ? approvals("2") : []),
        ],
        approvals: {
          review: {
            binds_to: ["change", "triage"],
            approvers: { static: ["user:" + reviewer.id] },
          },
        },
      },
    },
  };
}
function harness(
  options: SetupOptions = {},
  scheduler: Partial<SchedulerOptions> = {},
  twice = false,
) {
  return setup({
    ...options,
    docs: [doc(twice)],
    engine: {
      ...options.engine,
      autonomyProjections: { [`autonomy:${snapshot.scopeKey}`]: projection },
    },
    approvals: approvalPolicies(),
    scheduler: { authoritySnapshot: async () => snapshot, submissionFence: fence, ...scheduler },
  });
}
async function submit(t: Harness, sample = audit(), dedupeKey = "issue-42") {
  const c = createCoordinator({
    engine: t.engine,
    factory: t.factory,
    estimator: {
      estimate: () => ({
        usd: { low: 1, expected: 1, high: 1 },
        minutes: { low: 1, expected: 1, high: 1 },
        basis: { kind: "prices", note: "fixture" },
        byStage: [],
      }),
    },
    auditAdmission: sample,
  });
  const r = await c.submitWorkItem(t.request({ workflow, dedupeKey }));
  if (!r.ok) throw Error(r.error.message);
  return r.value.runId;
}
it("journals each decision snapshot and enqueues both sampled effects from one admission draw", async () => {
  let reads = 0;
  const t = await harness(
    {},
    {
      authoritySnapshot: async () => {
        reads++;
        return snapshot;
      },
    },
    true,
  );
  const id = await submit(t);
  await t.drain();
  const events = await t.events(id);
  expect(events.filter((e) => e.type === "autonomy.audit_sampled")).toHaveLength(1);
  const decisions = events.filter(
    (e) => e.type === "approval.requested" || e.type === "approval.auto_approved",
  );
  expect(decisions.map((e) => e.payload.authority)).toEqual(Array(4).fill(snapshot));
  expect(
    events.filter((e) => e.type === "approval.auto_approved").map((e) => e.payload.sampledForAudit),
  ).toEqual([true, true]);
  const rows: Record<string, unknown> = await t.engine.core.projections("");
  const ledger = rows[`autonomy:${snapshot.scopeKey}`] as AutonomyState;
  expect(Object.values(ledger.audits).map((row) => row.effect)).toEqual([effect, effect]);
  expect((await t.checkLog()).matches).toBe(true);
  const first = events.find((e) => e.type === "approval.requested");
  if (!first?.payload.authority) throw Error("missing decision");
  const before = foldLog(events.slice(0, events.indexOf(first))).get(id);
  if (!before) throw Error("missing run");
  const replay = decideRun(
    {
      type: "open_approval",
      stage: first.payload.stage,
      resolver: {},
      authority: first.payload.authority,
      autoDispatchAvailable: true,
    },
    before,
    first.stream,
    first.actor,
    Date.parse(first.occurredAt),
    t.engine.deps,
  );
  if (!("facts" in replay)) throw Error("replay refused");
  expect(replay.facts.map((f) => ({ type: f.type, payload: f.payload }))).toEqual(
    events
      .slice(events.indexOf(first), events.indexOf(first) + replay.facts.length)
      .map((e) => ({ type: e.type, payload: e.payload })),
  );
  expect(reads).toBe(2);
});
it("retains the lineage draw and key through retries, resubmission, rotation and a higher rate", async () => {
  const t = await harness();
  const id = await submit(t, audit(1e-8));
  expect(await submit(t, audit(1e-8))).toBe(id);
  const next = await harness({ store: t.store, blobs: t.blobs });
  await submit(next, audit(1, "test-key-2"), "issue-42-again");
  const draws = (await next.events())
    .filter((e) => e.type === "autonomy.audit_sampled")
    .map((e) => e.payload);
  expect(draws).toHaveLength(2);
  expect(draws[1]).toMatchObject({
    keyId: "test-key-1",
    draw: draws[0]?.draw,
    rate: 1,
    sampledForAudit: true,
  });
  expect(draws[0]).toMatchObject({ draw: "475ffb819c68dcd0", sampledForAudit: false });
});
it("uses the exact decimal threshold with a strict unsigned 64-bit comparison", () => {
  const sample = {
    runId: "r_a",
    lineageId: "lineage",
    scopeKey: snapshot.scopeKey,
    keyId: "test-key",
    samplerVersion: 1,
    rate: 0.1,
    sampledForAudit: false,
  };
  expect(retainAuditDraw({ ...sample, draw: "1999999999999998" }).sampledForAudit).toBe(true);
  expect(retainAuditDraw({ ...sample, draw: "1999999999999999" }).sampledForAudit).toBe(false);
  expect(retainAuditDraw({ ...sample, rate: 1, draw: "ffffffffffffffff" }).sampledForAudit).toBe(
    true,
  );
});
it("blinds shadow predictions and keeps legacy and high-risk requests human", async () => {
  for (const kind of ["shadow", "legacy", "high"]) {
    const authority =
      kind === "legacy"
        ? undefined
        : kind === "shadow"
          ? {
              ...snapshot,
              mode: "shadow" as const,
              shadowPrediction: { wouldAutoApprove: false, vetoes: ["private prediction"] },
            }
          : snapshot;
    const t = await harness(
      { triage: { risk: kind === "high" ? "high" : "low" } },
      { authoritySnapshot: async () => authority },
    );
    const id = await submit(t);
    await t.drain();
    expect((await t.view(id)).status).toBe("awaiting_approval");
    const events = await t.events(id);
    expect(events.some((e) => e.type === "approval.auto_approved")).toBe(false);
    const request = events.find((e) => e.type === "approval.requested");
    if (!request) throw Error("missing request");
    if (kind === "shadow") expect(request.payload.authority).toEqual(authority);
    expect(approverRunEvent(request).payload).not.toHaveProperty("authority");
    expect(approverRunEvent(request).payload).not.toHaveProperty("wouldAutoApprove");
    expect(JSON.stringify(events.map(approverRunEvent))).not.toContain("private prediction");
  }
});
it("resumes a fenced effect once, only under a new human approval on every original hash", async () => {
  let calls = 0;
  const t = await harness(
    {},
    {
      resolverInputs: async (run) => {
        if (run.approvalRecheck?.fenced) throw Error("simulated restart before reopening");
        return {};
      },
      submissionFence: {
        submit: async (req) => {
          calls++;
          return {
            ok: true,
            value: {
              status: "awaiting_human",
              revokedApprovalId: req.approval?.approvalId ?? "",
              humanApprovalId: "human-after-fence",
              artifactHash: req.artifactHash,
            },
          };
        },
      },
    },
  );
  const id = await submit(t);
  await expect(t.drain()).rejects.toThrow("simulated restart before reopening");
  expect(calls).toBe(1);
  expect(t.effectors.calls.filter((c) => c.effect === effect)).toHaveLength(0);
  const restarted = await harness({ store: t.store, blobs: t.blobs });
  await restarted.drain();
  const events = await restarted.events(id);
  const revoked = events.find((e) => e.type === "approval.auto_approved");
  const human = events
    .filter((e) => e.type === "approval.requested")
    .filter((e) => e.payload.reopensFencedApprovalId === revoked?.payload.approvalId);
  expect(human).toHaveLength(1);
  expect(events.filter((e) => e.type === "effect.fenced")).toHaveLength(1);
  expect(human[0]?.payload.bindsTo).toEqual(revoked?.payload.bindsTo);
  const fallback = human[0]?.payload;
  if (!fallback) throw Error("missing human fallback");
  const stale = await restarted.act(id, {
    kind: "decide",
    approvalId: fallback.approvalId,
    decision: "approve",
    bindsTo: fallback.bindsTo.map((b) => ({ ...b, hash })),
  });
  expect(stale.ok).toBe(false);
  expect((await restarted.decide(id, "approve")).ok).toBe(true);
  await restarted.drain();
  expect(
    restarted.effectors.calls.filter((c) => c.effect === effect).map((c) => c.approval),
  ).toEqual([{ approvalId: "human-after-fence", bindsTo: revoked?.payload.bindsTo }]);
  expect((await restarted.view(id)).status).toBe("succeeded");
  expect((await restarted.checkLog()).matches).toBe(true);
});

it("reopens one same-hash approval when the fence lacks a binding", async () => {
  const t = await harness(
    {},
    {
      submissionFence: {
        submit: async () => ({
          ok: false,
          error: { code: "missing_authority_or_binding", message: "Missing binding" },
        }),
      },
    },
  );
  const id = await submit(t);
  await t.drain();
  const events = await t.events(id);
  const grant = events.find((e) => e.type === "approval.auto_approved");
  const human = events
    .filter((e) => e.type === "approval.requested")
    .filter((e) => e.payload.reopensFencedApprovalId === grant?.payload.approvalId);
  expect(human).toHaveLength(1);
  expect(human[0]?.payload.bindsTo).toEqual(grant?.payload.bindsTo);
  expect((await t.view(id)).status).toBe("awaiting_approval");
});

it("reconciles an ambiguous submission under its original key", async () => {
  const keys: string[] = [];
  const t = await harness(
    {},
    {
      submissionFence: {
        submit: async (req) => {
          keys.push(req.idempotencyKey);
          if (keys.length === 1) throw Error("response lost");
          return { ok: true, value: { ok: true, result: {} } };
        },
      },
    },
  );
  const id = await submit(t);
  await t.drain();
  expect(
    (await t.events(id)).filter((e) => e.type === "effect.failed").map((e) => e.payload),
  ).toContainEqual(
    expect.objectContaining({
      retryable: true,
      error: expect.objectContaining({ code: "outcome_unknown" }),
    }),
  );
  t.clock.now += 600_000;
  await t.drain();
  expect(keys).toEqual([keys[0], keys[0]]);
  expect((await t.view(id)).status).toBe("succeeded");
});

it("checks withdrawal at the auto-approved handoff even after recording effect.started", async () => {
  const model = { providerId: "test", modelId: "dev" };
  const target = { kind: "workflow" as const, tenantId: "t", teamId: "eng", workflow };
  const authority = createModelWithdrawal({
    advanceGeneration,
    resolve: withdrawalCatalog([model]),
  });
  let submitted = 0;
  const t = await harness(
    {
      engine: { modelWithdrawal: { authority, scopeFor: () => target, modelsFor: () => [model] } },
      core: {
        async prepareFact(tx, fact) {
          if (
            fact.type === "effect.started" &&
            (fact.payload as { effect?: string }).effect === effect
          ) {
            const result = await authority.withdraw(
              tx,
              { ...target, userId: "operator", roles: ["admin"] },
              { target, model, reason: "emergency withdrawal", expectedGeneration: 0 },
            );
            expect(result.ok).toBe(true);
          }
          return fact;
        },
      },
    },
    {
      submissionFence: {
        async submit() {
          submitted++;
          return { ok: true, value: { ok: true, result: {} } };
        },
      },
    },
  );
  const id = await submit(t);
  await t.drain();
  expect(await t.types(id)).toContain("approval.auto_approved");
  expect((await t.view(id)).status).toBe("canceled");
  expect(submitted).toBe(0);
});
