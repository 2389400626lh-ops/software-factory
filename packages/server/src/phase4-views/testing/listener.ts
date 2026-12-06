// Recorded acceptance data. Start as a separate HTTP process so CLI and web tests use their
// normal transports without importing another workspace's private source files.
import { createHash } from "node:crypto";
import {
  type FactoryEvent,
  type Role,
  type RunDetailResponse,
  validate,
} from "@agentrail/contracts";
import { canonical, composeDomains, type Domain, engine, type Json } from "@agentrail/core";
import type { AutonomyPolicy } from "@agentrail/ledger";
import { openSqlite } from "@agentrail/store";
import { Hono } from "hono";
import { serveNode } from "../../serve-node.ts";
import type { ServerEnv } from "../../team.ts";
import { createPhase4Authority, mountPhase4Views } from "../index.ts";

const digest = (value: unknown) =>
  `sha256:${createHash("sha256").update(canonical(value)).digest("hex")}`;
const team = { tenantId: "tenant", teamId: "team" };
const demote_on = [
  "revert",
  "incident",
  "failed_audit",
  "policy_tightening",
  "audit_backlog",
] as const;
const policy: AutonomyPolicy = {
  floor: {
    min_runs: 1,
    human_agreement: { comparator: ">=", value: 1 },
    reverts_14d: 0,
    false_positives: 0,
    high_findings: 0,
    audit_sample: 1,
    audit_backlog_max_age: "1d",
    audit_backlog_max_count: 10,
    demote_on: [...demote_on],
  },
  settings: {
    scope: { tiers: ["low"] },
    mode: "auto",
    promote_when: { min_runs: 1, human_agreement: ">=1", reverts_14d: 0 },
    audit_sample: 1,
    demote_on: [...demote_on],
  },
  workflow: "perf.optimize",
  authorityNodes: ["coord"],
  scope: {
    ...team,
    action: "git.merge",
    riskTier: "low",
    taskClass: "perf",
    policyDigest: digest("policy"),
  },
  behavior: {
    template: digest("template"),
    agents: {},
    profiles: {},
    stages: {},
    gates: {},
    rubrics: {},
    contextRecords: {},
  },
};
const sqlite = (
  process.versions.bun
    ? await import("@agentrail/store/sqlite-bun")
    : await import("@agentrail/store/sqlite-node")
).open;
const store = await openSqlite(sqlite, ":memory:");
const setup = createPhase4Authority(
  [
    policy,
    { ...policy, workflow: "design.review", scope: { ...policy.scope, taskClass: "design" } },
  ],
  digest,
  ["coord"],
);
const fixture: Domain<{ type: string; payload: Json }, Record<string, never>> = {
  projections: {},
  completed: () => undefined,
  accepts(event) {
    const check = validate("Event", event);
    if (!check.ok) throw Error(JSON.stringify(check.errors));
    return true;
  },
  decide: (cmd) => [{ ...cmd.body, typeVersion: 1 }],
};
const domain = composeDomains([...setup.domains, { prefix: "run:", domain: fixture }]);
Object.assign(domain.projections, setup.scopeProjections);
const runtime = engine(store, "coord", domain);
const authority = setup.bind({
  handle: runtime.handle,
  underAuthority: runtime.retentionTransaction,
});
const key = authority.keys[0]!;
const emptyKey = authority.keys[1]!;
const app = new Hono<ServerEnv>();
const stage = { id: "apply", attempt: 1 };
const runId = "r_perf";
const restrictedId = "r_sre";
const opaque = digest("opaque ref");
const hash = digest("reviewed bytes");
let sequence = 0;
async function record(type: string, payload: Json, id: string, human = false) {
  const result = await runtime.handle({
    stream: `run:${id}`,
    key: `fixture:${++sequence}`,
    actor: human
      ? { kind: "user", id: "reviewer" }
      : type === "effect.succeeded"
        ? { kind: "effector", name: "git.merge", approvalId: "auto1" }
        : { kind: "system", component: "workflow" },
    body: { type, payload },
  });
  if (!result.ok || !result.ids[0]) throw Error(`Could not record ${type}`);
}

const workItem = { id: "w_test", title: "Measured change" };
const gates = {
  total: 1,
  passed: 1,
  failed: 0,
  advisory: 0,
  inconclusive: 0,
  error: 0,
  waived: 0,
  pending: 0,
};
const cost = { usd: 0 };
const time = { activeMs: 0, wallMs: 0 };
const at = "2026-12-01T00:00:00.000Z";
const primary = { pass: 1, fail: 0, denominator: 1 };
const candidate = { pass: 0, fail: 1, denominator: 1 };
const scores = {
  coverage: { total: 2, paired: 1, excluded: 1, baselineMissing: 0, candidateMissing: 1 },
  pairedScores: { deltaPoints: -1, possiblePoints: 2, baseline: primary, candidate },
};

mountPhase4Views(app, {
  team,
  authority,
  async viewer(c) {
    const grant = c.req.header("x-test-viewer") ?? "factory";
    if (grant === "expired") return;
    const role: Role = grant === "approver" || grant === "maintainer" ? grant : "admin";
    return {
      ...team,
      teamId: grant === "other" ? "cross-team" : team.teamId,
      userId: grant,
      roles: [role],
      restricted: grant !== "approver",
      factoryOperator: grant === "factory",
    };
  },
  source: {
    restrictedRun: (id) => id === restrictedId,
    async getRun(id): Promise<RunDetailResponse | undefined> {
      if (id !== runId && id !== restrictedId) return;
      const workflow = {
        name: id === restrictedId ? "sre.investigate" : policy.workflow,
        version: 1,
      };
      return {
        run: {
          id,
          workItem,
          workflow,
          status: "succeeded",
          stages: [],
          gates,
          cost,
          time,
          createdAt: at,
          updatedAt: at,
        },
        events: (await runtime.history()).filter((e) => e.stream === `run:${id}`) as FactoryEvent[],
        evidence: [
          {
            runId: id,
            workItem,
            workflow,
            approving: [],
            evidenceHash: hash,
            gateSummary: gates,
            claims: [],
            cost,
            time,
            gates: [
              {
                name: id === restrictedId ? "citations_resolve" : "confirm",
                kind: id === restrictedId ? "builtin.citations_resolve" : "builtin.bench_compare",
                enforcement: "hard_mandatory",
                state: "done",
                result: "pass",
                artifactHash: hash,
                detail: id === restrictedId ? "Restricted citation" : "ci95=[103/100,108/100]",
                summary:
                  id === restrictedId ? "Citations resolve" : "All guards meet their tolerances",
              },
            ],
          },
        ],
      };
    },
  },
  resolveOpaqueRef: async (ref, rights) =>
    ref === opaque && (await rights()).restricted
      ? { runId: restrictedId, approvalId: "approval_sre", workItemId: workItem.id }
      : undefined,
  calibration: async (workflow) =>
    workflow === policy.workflow
      ? [
          {
            team,
            value: {
              workflow,
              rubricVersion: "1",
              model: "test-model",
              threshold: 0.5,
              cohort: "routine",
              cohortDigest: digest("calibration"),
              truePositive: 0,
              trueNegative: 3,
              falsePositive: 0,
              falseNegative: 0,
              missing: 0,
              abstained: 0,
              caseCount: 3,
            },
          },
        ]
      : [],
  replay: async (id) =>
    id !== "comparison"
      ? undefined
      : {
          team,
          value: {
            ok: true,
            reportDigest: digest("report"),
            guardRegressions: [{ caseId: "case-1", guard: "test.guard" }],
            report: {
              version: 1,
              manifestDigest: digest("manifest"),
              baselineConfig: digest("base"),
              candidateConfig: digest("candidate"),
              ...scores,
              splits: { test: scores, holdout: scores },
              humanReviewMs: { measured: 0, missing: 2, total: null },
              rows: [
                {
                  caseId: "case-1",
                  split: "test",
                  possible: 2,
                  baseline: 2,
                  candidate: 1,
                  delta: -1,
                  baselineTranscript: null,
                  candidateTranscript: null,
                },
                {
                  caseId: "case-2",
                  split: "holdout",
                  possible: 2,
                  baseline: 2,
                  candidate: null,
                  delta: null,
                  baselineTranscript: null,
                  candidateTranscript: null,
                },
              ],
            },
          },
        },
});

async function promote(mode: "shadow" | "auto") {
  const state = (await authority.read(key, false))!.status;
  const reply = await app.request(`/api/v0/operator/autonomy/${key}/promote`, {
    method: "POST",
    body: JSON.stringify({
      mode,
      expectedFence: state.fence,
      cohortDigest: state.promotion.cohort?.cohortDigest,
    }),
  });
  if (!reply.ok) throw Error(`Could not promote ${mode}: ${await reply.text()}`);
}
await promote("shadow");
const shadow = (await authority.read(key, false))!.status.fence;
const pair = { runId: "r_prior", approvalId: "prior", bindsTo: [{ name: "plan", hash }] };
await record(
  "approval.requested",
  {
    ...pair,
    stage,
    policy: "auto",
    quorum: [{ group: "eng", required: 1 }],
    authority: { ...shadow, shadowPrediction: { wouldAutoApprove: false, vetoes: [] } },
  },
  pair.runId,
);
await record(
  "approval.decided",
  { ...pair, decision: "reject", channel: "web", comment: "Reviewed" },
  pair.runId,
  true,
);
await promote("auto");
const active = (await authority.read(key, false))!.status.fence;
await record(
  "approval.auto_approved",
  {
    ...pair,
    runId,
    stage,
    approvalId: "auto1",
    policy: "auto",
    sampledForAudit: true,
    authority: { ...active, shadowPrediction: { wouldAutoApprove: true, vetoes: [] } },
  },
  runId,
);
const effect = {
  runId,
  stage,
  effect: policy.scope.action,
  kind: "effector",
  idempotencyKey: "r_perf:apply:1:git.merge",
};
await record("effect.requested", { ...effect, approvalId: "auto1", artifactHash: hash }, runId);
await record(
  "effect.succeeded",
  { runId, effect: effect.effect, kind: effect.kind, idempotencyKey: effect.idempotencyKey },
  runId,
);

const listener = await serveNode({
  hostname: "127.0.0.1",
  port: 0,
  fetch: (request) => app.fetch(request),
});
process.stdout.write(
  JSON.stringify({ base: `http://127.0.0.1:${listener.port}`, key, emptyKey, opaque }) + "\n",
);
process.stdin.resume();
process.stdin.once("end", async () => {
  await listener.close();
  await store.close();
});
