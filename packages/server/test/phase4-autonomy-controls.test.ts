import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type ApprovalAutoApprovedPayload, autonomyScopeKey, validate } from "@agentrail/contracts";
import { canonical, composeDomains, type Domain, engine, type Json } from "@agentrail/core";
import type { AutonomyPolicy, AutonomyState } from "@agentrail/ledger";
import { openSqlite } from "@agentrail/store";
import { Hono } from "hono";
import { describe, expect, it } from "vitest";
import {
  type AutonomyOperator,
  autonomyRoutes,
  createAutonomyControlDomain,
  createAutonomyControls,
  createAutonomySubmissionAuthority,
} from "../src/autonomy/index.ts";
import type { ServerEnv } from "../src/team.ts";

const sqlite = (
  process.versions.bun
    ? await import("@agentrail/store/sqlite-bun")
    : await import("@agentrail/store/sqlite-node")
).open;
const digest = (value: unknown) =>
  `sha256:${createHash("sha256").update(canonical(value)).digest("hex")}`;
const triggers = [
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
    audit_backlog_max_count: 1,
    demote_on: [...triggers],
  },
  settings: {
    scope: { tiers: ["low"] },
    mode: "auto",
    promote_when: { min_runs: 1, human_agreement: ">=1", reverts_14d: 0 },
    audit_sample: 1,
    demote_on: [...triggers],
  },
  workflow: "dev.merge",
  authorityNodes: ["coord"],
  scope: {
    tenantId: "tenant",
    teamId: "team",
    action: "git.merge",
    riskTier: "low",
    taskClass: "dev",
    policyDigest: digest("policy"),
  },
  behavior: {
    template: digest("template"),
    agents: {},
    profiles: {},
    gates: {},
    stages: {},
    rubrics: {},
    contextRecords: {},
  },
};
const operator: AutonomyOperator = {
  userId: "alice",
  roles: ["admin"],
  tenantId: "tenant",
  teamId: "team",
};
const target = { kind: "workflow", teamId: "team", tenantId: "tenant", workflow: "dev.merge" };
const request = { target, enabled: true, expectedGeneration: 0, reason: "incident" };
const key = autonomyScopeKey(policy.scope, policy.behavior, digest);
async function start(path: string, writer = "coord") {
  const store = await openSqlite(sqlite, path);
  const catalog = createAutonomyControlDomain([policy], digest, ["coord", "successor"]);
  const fixture: Domain<{ type: string; payload: Json }, Record<string, never>> = {
    projections: {},
    accepts: (e) => validate("Event", e).ok,
    decide: (cmd) => [{ ...cmd.body, typeVersion: 1 }],
  };
  const domain = composeDomains([
    { prefix: "autonomy:", domain: catalog.domain },
    { prefix: "run:", domain: fixture },
  ]);
  Object.assign(domain.projections, catalog.scopeProjections);
  const e = engine(store, writer, domain);
  return {
    e,
    catalog,
    store,
    controls: createAutonomyControls(catalog, {
      handle: e.handle,
      underAuthority: e.retentionTransaction,
    }),
  };
}
describe("authority writer controls", () => {
  it("rejects anonymous, unprivileged, cross-team and team-only global commands", async () => {
    const { store, controls, e } = await start(":memory:");
    try {
      for (const who of [
        undefined,
        { ...operator, roles: ["viewer"] as const },
        { ...operator, teamId: "other" },
        { ...operator, tenantId: "other" },
      ]) {
        expect((await controls.setSwitch(who, request)).ok).toBe(false);
        expect((await controls.status(who, key)).ok).toBe(false);
      }
      expect(
        await controls.setSwitch(operator, { ...request, target: { kind: "global" } }),
      ).toMatchObject({ status: 403 });
      expect(
        await controls.setSwitch(operator, {
          ...request,
          target: { ...target, workflow: "does.not.exist" },
        }),
      ).toMatchObject({ ok: false, status: 404, error: "unknown_scope" });
      expect(await e.history()).toHaveLength(0);
    } finally {
      await store.close();
    }
  });
  it("orders racing switches, preserves generations across reopen by a successor, and audits demotion", async () => {
    const dir = mkdtempSync(join(tmpdir(), "sf-p4-10b-"));
    const path = join(dir, "store");
    let runtime = await start(path);
    try {
      const results = await Promise.all([
        runtime.controls.setSwitch(operator, request),
        runtime.controls.setSwitch(operator, request),
      ]);
      expect(results.filter((r) => r.ok)).toHaveLength(1);
      const event = (await runtime.e.history())[0];
      expect(event).toMatchObject({
        type: "autonomy.switch_changed",
        actor: { kind: "user", id: "alice" },
        payload: { target, generation: 1, reason: "incident", enabled: true },
      });
      expect(results.find((r) => r.ok)).toMatchObject({
        value: { generation: 1, eventId: event?.id },
      });
      await runtime.store.close();
      runtime = await start(path, "successor");
      expect(await runtime.controls.setSwitch(operator, request)).toMatchObject({ status: 409 });
      expect(
        await runtime.controls.setSwitch(operator, {
          ...request,
          enabled: false,
          expectedGeneration: 1,
        }),
      ).toMatchObject({ value: { generation: 2 } });
      expect(
        await runtime.controls.setSwitch(
          { ...operator, factoryOperator: true },
          { ...request, target: { kind: "global" } },
        ),
      ).toMatchObject({ value: { generation: 1 } });
      const status = await runtime.controls.status(operator, key);
      expect(status).toMatchObject({
        value: {
          eligible: false,
          teamSwitchActive: false,
          globalSwitchActive: true,
          fence: { epoch: 3, teamSwitchGen: 2, globalSwitchGen: 1, mode: "approve" },
        },
      });
      if (!status.ok) throw Error("missing status");
      const demote = { expectedFence: status.value.fence, reason: "operator review" };
      expect(
        await runtime.controls.demote({ ...operator, teamId: "other" }, key, demote),
      ).toMatchObject({ status: 403 });
      expect((await runtime.controls.demote(operator, key, demote)).ok).toBe(true);
      expect(await runtime.controls.demote(operator, key, demote)).toMatchObject({ status: 409 });
      expect((await runtime.e.history()).at(-1)).toMatchObject({
        type: "autonomy.demoted",
        actor: { kind: "user", id: operator.userId },
        payload: { reason: "operator", fence: { epoch: 4 } },
      });
    } finally {
      await runtime.store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
  it("reads the switch committed after journaled auto approval and worker lease in the submission transaction", async () => {
    const { controls, catalog, store, e } = await start(":memory:");
    try {
      let seq = 0;
      async function record(type: string, payload: Json, human = false, runId = "r_test") {
        const r = await e.handle({
          key: `fixture:${++seq}`,
          stream: `run:${runId}`,
          actor: human
            ? { kind: "user", id: "reviewer" }
            : { kind: "system", component: "workflow" },
          body: { type, payload },
        });
        if (!r.ok || !r.ids[0]) throw Error(`failed to record ${type}`);
        return r.ids[0];
      }
      async function state() {
        return (await e.projections("run:r_test"))[`autonomy:${key}`] as AutonomyState;
      }
      async function promote(mode: "shadow" | "auto") {
        const { fence, cohort } = await state();
        if (!cohort) throw Error("missing cohort");
        await record("autonomy.promoted", {
          cohort,
          fence: {
            ...fence,
            mode,
            transitionSeq: fence.transitionSeq + 1,
            transitionId: `promote-${mode}`,
          },
        });
      }
      await promote("shadow");
      const shadow = await state();
      const prior = {
        runId: "r_prior",
        approvalId: "prior",
        bindsTo: [{ name: "plan", hash: digest("prior") }],
      };
      await record(
        "approval.requested",
        {
          ...prior,
          stage: { id: "review", attempt: 1 },
          policy: "auto",
          quorum: [{ group: "eng", required: 1 }],
          authority: { ...shadow.fence, shadowPrediction: { wouldAutoApprove: false, vetoes: [] } },
        },
        false,
        prior.runId,
      );
      await record(
        "approval.decided",
        { ...prior, decision: "reject", channel: "web", comment: "reviewed change" },
        true,
        prior.runId,
      );
      await promote("auto");
      const earned = await state();
      expect(earned.fence.mode).toBe("auto");
      const hash = digest("approved bytes");
      const approval: ApprovalAutoApprovedPayload = {
        runId: "r_test",
        stage: { id: "review", attempt: 1 },
        approvalId: "auto1",
        policy: "auto",
        sampledForAudit: false,
        bindsTo: [{ name: "plan", hash }],
        authority: {
          ...earned.fence,
          mode: "auto",
          shadowPrediction: { wouldAutoApprove: true, vetoes: [] },
        },
      };
      const requestEffect = {
        effect: policy.scope.action,
        approvalId: approval.approvalId,
        artifactHash: hash,
        kind: "effector" as const,
        stage: { id: "apply", attempt: 1 },
        runId: "r_test",
        idempotencyKey: "r_test:apply:1:git.merge",
      };
      const approvalEventId = await record("approval.auto_approved", approval);
      const effectEventId = await record("effect.requested", requestEffect);
      const lease = await e.leases.claim("run:r_test", "worker", 60000);
      expect(lease.ok).toBe(true);
      let mutations = 0;
      const withAuthority = createAutonomySubmissionAuthority(catalog, controls, async () => ({
        riskTier: "low",
        bindings: approval.bindsTo,
        accept: async () => ++mutations,
      }));
      const job = { ...requestEffect, approval, approvalEventId, effectEventId };
      expect(await withAuthority(job, async (live) => live.eligible)).toBe(true);
      let signal: AbortSignal | undefined;
      const hanging = createAutonomySubmissionAuthority(
        catalog,
        controls,
        async () => ({
          riskTier: "low",
          bindings: approval.bindsTo,
          accept: async (_, abort) => {
            signal = abort;
            return new Promise<never>(() => {});
          },
        }),
        50,
      );
      await expect(hanging(job, async (live, accept) => accept(live.bindings))).rejects.toThrow(
        "accept_timeout_outcome_unknown",
      );
      expect(signal?.aborted).toBe(true);
      const escaped = await withAuthority(job, async (_live, accept) => accept);
      expect(() => escaped(approval.bindsTo)).toThrow("fenced submission");
      expect((await controls.setSwitch(operator, request)).ok).toBe(true);
      const view = await withAuthority(
        { ...requestEffect, approval, approvalEventId, effectEventId },
        async (live, accept) => {
          if (live.eligible) await accept(live.bindings);
          return live;
        },
      );
      expect(view).toMatchObject({
        eligible: false,
        teamSwitchActive: true,
        fence: { teamSwitchGen: 1 },
      });
      expect(mutations).toBe(0);
    } finally {
      await store.close();
    }
  });
  it("resolves HTTP authority separately from request fields and serves uncached status", async () => {
    const { controls, store } = await start(":memory:");
    try {
      const app = new Hono<ServerEnv>();
      let actor: AutonomyOperator | undefined;
      autonomyRoutes(app, controls, async () => actor);
      const toggle = (body: unknown) =>
        app.request("/api/v0/autonomy/switch", { method: "POST", body: JSON.stringify(body) });
      expect((await toggle({ ...request, userId: operator.userId })).status).toBe(401);
      actor = operator;
      expect((await toggle({ ...request, factoryOperator: true })).status).toBe(400);
      expect(await (await toggle(request)).json()).toMatchObject({ generation: 1, enabled: true });
      const status = await app.request(`/api/v0/autonomy/scopes/${key}`);
      expect(status.headers.get("cache-control")).toBe("no-store");
      expect(await status.json()).toMatchObject({ teamSwitchActive: true, eligible: false });
    } finally {
      await store.close();
    }
  });
  it("returns unavailable for a disconnected snapshot", async () => {
    const { controls, store } = await start(":memory:");
    await store.close();
    expect(await controls.status(operator, key)).toMatchObject({ ok: false, status: 503 });
  });
});
