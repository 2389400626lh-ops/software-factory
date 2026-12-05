import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  type AutonomyFields,
  type AutonomyFloors,
  approverApprovalPayload,
  approverRunEvent,
  autonomyScopeKey,
  type BehavioralConfig,
  boundedLoop,
  calendarDispatch,
  checkCapabilities,
  type DecisionAuthoritySnapshot,
  type FactoryEvent,
  fencedHumanFallback,
  type HandoffBinding,
  type LoopStage,
  loopBranchKeys,
  matchesAutoFence,
  meetsAutonomyFloors,
  type Stage,
  unguardedCalendarEffects,
  validate,
  validateRef,
  validHandoffBindings,
} from "../src/index.ts";
import { examplesDir, readYaml } from "./support.ts";

const hash = `sha256:${"a".repeat(64)}`;
const other = `sha256:${"b".repeat(64)}`;
const at = "2026-12-05T12:00:00Z";
const stage = { id: "window", attempt: 1 };
const binding = { name: "plan", hash };
const floor: AutonomyFloors = {
  min_runs: 30,
  human_agreement: { comparator: ">", value: 0.95 },
  reverts_14d: 1,
  false_positives: 0,
  high_findings: 0,
  audit_sample: 0.1,
  audit_backlog_max_age: "1d",
  audit_backlog_max_count: 5,
  demote_on: ["revert", "incident", "failed_audit", "policy_tightening", "audit_backlog"],
};
const fence = {
  scopeKey: hash,
  epoch: 2,
  transitionId: "transition-2",
  transitionSeq: 2,
  teamSwitchGen: 1,
  globalSwitchGen: 0,
  policyDigest: hash,
  mode: "auto",
} as const;
const prediction = { wouldAutoApprove: true, vetoes: [] };
const authority: DecisionAuthoritySnapshot = { ...fence, shadowPrediction: prediction };
const all = ["domains-and-autonomy", "scim"].flatMap((name) =>
  readYaml(`${examplesDir}/events/${name}.yaml`),
) as FactoryEvent[];
const envelope = {
  id: "coord:1",
  node: "coord",
  seq: 1,
  hlc: "1",
  stream: "run:r_demo",
  typeVersion: 1,
  occurredAt: at,
  actor: { kind: "system", component: "approvals" },
} as const;
const approval = { runId: "r_demo", stage, approvalId: "ap1", policy: "p", bindsTo: [binding] };
const valid = (file: string, name: string, value: unknown) =>
  validateRef(`${file}.schema.json#/$defs/${name}`, value).ok;

describe("domain event contracts", () => {
  for (const event of all)
    it(`requires the envelope actor and complete payload for ${event.type}`, () => {
      expect(validate("Event", event).ok).toBe(true);
      expect(
        validate("Event", { ...event, actor: { kind: "agent", runId: "r_demo", harness: "test" } })
          .ok,
      ).toBe(false);
      expect(validate("Event", { ...event, payload: {} }).ok).toBe(false);
      expect(validate("Event", { ...event, typeVersion: 2 }).ok).toBe(false);
    });

  it("keeps old approvals readable and blinds both approval event types and cards", () => {
    const entries = [
      {
        ...envelope,
        type: "approval.requested",
        payload: { ...approval, quorum: [{ group: "ops", required: 1 }], wouldAutoApprove: true },
      },
      {
        ...envelope,
        type: "approval.auto_approved",
        payload: { ...approval, sampledForAudit: true },
      },
    ] as const;
    for (const entry of entries) {
      expect(validate("Event", entry).ok).toBe(true);
      const payload = { ...entry.payload, authority };
      const checked = validate("Event", { ...entry, payload });
      if (!checked.ok) throw Error(JSON.stringify(checked.errors));
      expect(validate("Event", approverRunEvent(checked.value)).ok).toBe(true);
      expect(JSON.stringify(approverRunEvent(checked.value))).not.toMatch(
        /shadowPrediction|wouldAutoApprove|vetoes/,
      );
      if (
        checked.value.type === "approval.requested" ||
        checked.value.type === "approval.auto_approved"
      ) {
        expect(approverApprovalPayload(checked.value.payload)).toMatchObject({
          bindsTo: [binding],
        });
      }
      expect(payload.authority.shadowPrediction).toEqual(prediction);
      for (const key of Object.keys(authority)) {
        const incomplete = Object.fromEntries(
          Object.entries(authority).filter(([field]) => field !== key),
        );
        expect(
          validate("Event", { ...entry, payload: { ...payload, authority: incomplete } }).ok,
        ).toBe(false);
      }
    }
  });
});

describe("admission and authority", () => {
  it("qualifies the full effective behavior and policy, including context-only changes", () => {
    const config: BehavioralConfig = {
      template: hash,
      agents: { a: hash },
      profiles: { p: hash },
      stages: { review: { harness: "test", model: "test-model" } },
      gates: { ci: hash },
      rubrics: { review: hash },
      contextRecords: { spec: hash },
    };
    const scope = {
      tenantId: "acme",
      teamId: "ops",
      action: "dev.merge",
      riskTier: "low",
      taskClass: "docs",
      policyDigest: hash,
    } as const;
    const digest = (v: unknown) =>
      `sha256:${createHash("sha256").update(JSON.stringify(v)).digest("hex")}`;
    const key = autonomyScopeKey(scope, config, digest);
    for (const k of ["agents", "profiles", "gates", "rubrics", "contextRecords"] as const)
      expect(autonomyScopeKey(scope, { ...config, [k]: { changed: other } }, digest)).not.toBe(key);
    for (const change of [
      { template: other },
      { stages: { review: { harness: "different", model: "test-model" } } },
      { stages: { review: { harness: "test", model: "different" } } },
    ])
      expect(autonomyScopeKey(scope, { ...config, ...change }, digest)).not.toBe(key);
    expect(autonomyScopeKey({ ...scope, policyDigest: other }, config, digest)).not.toBe(key);
  });
  it("reopens the fenced hash under a stable human request id", () => {
    const event = all.find((e) => e.type === "effect.fenced");
    if (!event) throw Error("missing fence fixture");
    const fallback = fencedHumanFallback(event.payload);
    expect(fallback).toEqual({
      status: "awaiting_human",
      artifactHash: event.payload.artifactHash,
      revokedApprovalId: event.payload.approvalId,
      humanApprovalId: event.payload.humanApprovalId,
    });
    expect(fencedHumanFallback(event.payload)).toEqual(fallback);
  });
  it("requires both clear switches and the exact recorded fence at submission", () => {
    const clear = { teamActive: false, globalActive: false };
    expect(matchesAutoFence(undefined, fence, clear)).toBe(false);
    expect(matchesAutoFence(authority, fence, clear)).toBe(true);
    for (const change of [
      { teamSwitchGen: 2 },
      { globalSwitchGen: 1 },
      { scopeKey: other },
      { epoch: 3 },
      { transitionId: "another" },
      { transitionSeq: 3 },
      { policyDigest: other },
      { mode: "approve" as const },
    ])
      expect(matchesAutoFence(authority, { ...fence, ...change }, clear)).toBe(false);
    for (const change of [{ teamActive: true }, { globalActive: true }])
      expect(matchesAutoFence(authority, fence, { ...clear, ...change })).toBe(false);
  });
  it("refuses unsupported worker capabilities and historical unbounded loop compilation", () => {
    expect(checkCapabilities(["bench"], new Set(["bench"]))).toEqual({ ok: true });
    expect(checkCapabilities(["unknown"], new Set(["bench"]))).toEqual({
      ok: false,
      unsupported: ["unknown"],
    });
    const loop: LoopStage = {
      kind: "loop",
      id: "search",
      until: "true",
      body: [{ id: "pause", kind: "wait", for: "1s" }],
    };
    expect(validate("Stage", loop).ok).toBe(true);
    expect(boundedLoop(loop)).toBe(false);
    expect(boundedLoop({ ...loop, max_iterations: 2 })).toBe(true);
    for (const amount of [0, -1])
      expect(validate("Stage", { ...loop, iteration_budget: { max_cost_usd: amount } }).ok).toBe(
        false,
      );
    const id = { runId: "r_demo", loopId: "search", iteration: 1, branch: 2 };
    const keys = loopBranchKeys(id);
    expect(keys).toEqual({
      gitBranch: "factory/r_demo/search/i1/b2",
      sandboxKey: "factory-r_demo-search-i1-b2",
      leaseKey: keys.gitBranch,
      reservationKey: keys.gitBranch,
      blackboard: "factory/r_demo/search/i1",
      entry: "b2",
    });
    expect(loopBranchKeys({ ...id, iteration: 2 }).blackboard).not.toBe(keys.blackboard);
    expect(() => loopBranchKeys({ ...id, loopId: "a/b" })).toThrow();
  });
  it("applies floors after overlays, including strict and near-equal agreement bounds", () => {
    const promote = { min_runs: 30, human_agreement: ">0.95", reverts_14d: 1 };
    const good: AutonomyFields = {
      promote_when: promote,
      demote_on: floor.demote_on,
      audit_sample: 0.1,
    };
    expect(meetsAutonomyFloors(good, floor)).toBe(true);
    expect(meetsAutonomyFloors(good)).toBe(false);
    for (const change of [
      { min_runs: 29 },
      { human_agreement: ">=0.95" },
      { human_agreement: ">0.94999999999999999" },
      { reverts_14d: 2 },
    ])
      expect(meetsAutonomyFloors({ ...good, promote_when: { ...promote, ...change } }, floor)).toBe(
        false,
      );
    expect(meetsAutonomyFloors({ ...good, audit_sample: 0.09 }, floor)).toBe(false);
    expect(meetsAutonomyFloors({ ...good, demote_on: ["incident"] }, floor)).toBe(false);
    for (const bad of [
      { audit_sample: 0 },
      { audit_sample: 1.1 },
      { min_runs: 0 },
      { false_positives: 1 },
      { high_findings: 1 },
      { audit_backlog_max_age: "0d" },
      { audit_backlog_max_count: 0 },
      { demote_on: ["incident"] },
      { reverts_14d: -1 },
    ])
      expect(valid("team-policy", "AutonomyFloors", { ...floor, ...bad })).toBe(false);
  });
});

describe("calendar and handoff boundaries", () => {
  it("requires a dominating unconditional wait on the effect's team calendar", () => {
    const policy = { calendar_protection: { "devops.apply": "changes" } };
    const effect: Stage = { id: "apply", kind: "effect", effector: "terraform.apply" };
    const classify = (name: string) => (name === "terraform.apply" ? "devops.apply" : undefined);
    const wait: Stage = {
      id: "window",
      kind: "wait",
      calendar: "changes",
      until: "calendar.in_window",
      timeout: "1h",
    };
    expect(unguardedCalendarEffects([wait, effect], policy, classify)).toEqual([]);
    for (const stages of [
      [effect, wait],
      [{ ...wait, when: "false" }, effect],
      [{ ...wait, calendar: "other" }, effect],
      [{ ...wait, until: "true" }, effect],
      [{ ...wait, on_timeout: "continue" as const }, effect],
      [{ kind: "loop" as const, id: "search", until: "false", body: [wait] }, effect],
    ])
      expect(unguardedCalendarEffects(stages, policy, classify)).toEqual(["apply"]);
  });

  it("requires a fresh observation or one consumable independent grant for the exact effect", () => {
    const grant = all.find((e) => e.type === "wait.override_granted");
    if (!grant) throw Error("missing grant example");
    const { evidence, ...scope } = grant.payload;
    const observed = { ...scope, evidence };
    const override = { grant, unused: true, authorizedIndependentActor: true };
    expect(
      calendarDispatch(
        "changes",
        scope,
        { ...observed, evidence: { ...evidence, inWindow: true } },
        at,
      ),
    ).toEqual({
      ok: true,
    });
    expect(calendarDispatch("changes", scope, observed, at)).toEqual({ ok: false });
    expect(calendarDispatch("changes", scope, observed, at, override)).toEqual({
      ok: true,
      consumeOverrideId: grant.payload.overrideId,
    });
    for (const change of [
      { runId: "r_other" },
      { stage: { ...stage, attempt: 2 } },
      { planHash: other },
      { effect: "dev.apply" },
    ])
      expect(calendarDispatch("changes", { ...scope, ...change }, observed, at, override)).toEqual({
        ok: false,
      });
    for (const change of [
      { calendarVersion: "new" },
      { calendar: "other" },
      { recordedAt: grant.payload.expiresAt },
    ])
      expect(
        calendarDispatch(
          "changes",
          scope,
          { ...observed, evidence: { ...evidence, ...change } },
          change.recordedAt ?? at,
          override,
        ),
      ).toEqual({
        ok: false,
      });
    expect(
      calendarDispatch(
        "changes",
        scope,
        { ...observed, evidence: { ...evidence, inWindow: true } },
        grant.payload.expiresAt,
      ),
    ).toEqual({ ok: false });
    for (const change of [{ unused: false }, { authorizedIndependentActor: false }])
      expect(calendarDispatch("changes", scope, observed, at, { ...override, ...change })).toEqual({
        ok: false,
      });
    expect(
      validate("Event", { ...grant, payload: { ...grant.payload, countsTowardQuorum: true } }).ok,
    ).toBe(false);
    expect(
      valid("events", "DispatchCalendarProof", {
        scope: { runId: scope.runId, stage, planHash: hash, effect: scope.effect },
        evidence,
      }),
    ).toBe(false);
  });

  it("checks schema-pinned, secret-scanned handoffs and their aggregate byte bound", () => {
    const input: HandoffBinding = {
      name: "plan",
      type: "terraform/plan",
      hash,
      sourceHash: other,
      schemaDigest: other,
      sizeBytes: 16384,
      classification: "restricted",
      sanitizationApprovalId: "approval-3",
      secretScan: { result: "pass", evidenceHash: hash },
    };
    const four = ["one", "two", "three", "four"].map((name) => ({ ...input, name }));
    expect(validHandoffBindings(four)).toBe(true);
    expect(validHandoffBindings([...four, { ...input, sizeBytes: 1 }])).toBe(false);
    expect(validHandoffBindings([input, input])).toBe(false);
    expect(validHandoffBindings([{ ...input, sizeBytes: 16385 }])).toBe(false);
    for (const k of ["schemaDigest", "hash", "secretScan", "sanitizationApprovalId"]) {
      expect(
        valid(
          "events",
          "HandoffBinding",
          Object.fromEntries(Object.entries(input).filter(([key]) => key !== k)),
        ),
      ).toBe(false);
    }
  });
  it("accepts both intake providers and keeps their stable identities out of legacy directory login", () => {
    for (const [kind, userId] of [
      ["forgejo", "10"],
      ["azure_devops", "10000000-1000-4000-8000-100000000001"],
    ]) {
      const identity = { kind, userId, origin: "https://forge.test" };
      expect(valid("common", "IntakeSource", { type: kind })).toBe(true);
      expect(valid("common", "IntakeSource", { type: `${kind}.pull_request` })).toBe(true);
      expect(valid("user", "ForgeIntakeIdentity", identity)).toBe(true);
      expect(
        valid("user", "ForgeIntakeIdentity", { ...identity, origin: "http://forge.test" }),
      ).toBe(false);
      expect(valid("user", "Identity", identity)).toBe(false);
    }
    const scim = all.find((e) => e.type === "directory.revocation_bumped");
    if (!scim) throw Error("missing SCIM example");
    expect(validate("Event", { ...scim, stream: "run:r_demo" }).ok).toBe(false);
    expect(
      validate("Event", { ...scim, payload: { ...scim.payload, revocationGeneration: 0 } }).ok,
    ).toBe(false);
  });
});

describe("operator and benchmark wire contracts", () => {
  const environment = {
    hardware: "bench-a",
    cpu: "model-1",
    cores: [0, 1],
    governor: "performance",
    os: "linux",
    kernel: "6.6",
    imageDigest: hash,
    toolchainDigest: other,
  };
  const manifest = {
    version: 1,
    environment,
    environmentFingerprint: hash,
    passId: "pass-1",
    leaseId: "lease-1",
    expiresAt: at,
    harnessHash: hash,
    oracleHash: hash,
    inputHash: hash,
    baselineHash: hash,
    candidateHash: other,
    seed: 2,
    measurementOrder: ["base", "head"],
  };
  const proof = {
    manifest,
    algorithm: "Ed25519",
    keyId: "test-signer",
    signature: `${"A".repeat(86)}==`,
  };
  const target = {
    kind: "workflow",
    tenantId: "tenant",
    teamId: "team",
    workflow: "dev.issue-to-pr",
  };
  const records: Record<string, Record<string, unknown>> = {
    BenchEnvironment: environment,
    BenchManifest: manifest,
    SignedBenchProof: proof,
    SwitchTarget: target,
    SetAutonomySwitchRequest: { target, expectedGeneration: 0, enabled: true, reason: "pause" },
    SwitchReceipt: { target, enabled: true, generation: 1, eventId: "coord:1" },
    DemoteAutonomyRequest: { expectedFence: fence, reason: "pause" },
    AuditQueueEntry: {
      auditId: "audit-1",
      idempotencyKey: "r_demo:apply:1:dev.merge",
      scopeKey: hash,
      runId: "r_demo",
      effect: "dev.merge",
      artifactHash: other,
      enqueuedAt: at,
    },
    AutonomyScopeView: {
      fence,
      teamSwitchActive: false,
      globalSwitchActive: false,
      eligible: false,
      reasons: ["backlog"],
      pendingAudits: 3,
    },
    ReplayComparisonView: {
      baselineDigest: hash,
      candidateDigest: other,
      caseSetDigest: hash,
      evidenceDigest: other,
      passed: 1,
      regressions: 0,
    },
    BehavioralConfig: {
      template: hash,
      agents: {},
      profiles: {},
      stages: {},
      gates: {},
      rubrics: {},
      contextRecords: {},
    },
    AutonomyScope: {
      tenantId: "tenant",
      teamId: "team",
      behavioralConfigDigest: hash,
      action: "dev.merge",
      riskTier: "low",
      taskClass: "docs",
      policyDigest: other,
    },
    LoopBranchIdentity: { runId: "r_demo", loopId: "search", iteration: 1, branch: 1 },
  };
  for (const [name, record] of Object.entries(records))
    it(`validates ${name} and refuses missing or unknown fields`, () => {
      expect(valid("domain", name, record)).toBe(true);
      expect(valid("domain", name, { ...record, unknown: true })).toBe(false);
      for (const key of Object.keys(record)) {
        expect(
          valid(
            "domain",
            name,
            Object.fromEntries(Object.entries(record).filter(([k]) => key !== k)),
          ),
          key,
        ).toBe(false);
      }
    });
});
