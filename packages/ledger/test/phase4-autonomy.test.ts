import { createHash } from "node:crypto";
import {
  type AuthorityFence,
  type AutonomyFields,
  type AutonomyFloors,
  type BehavioralConfig,
  type EventEnvelope,
  type ShadowPrediction,
  validate,
} from "@agentrail/contracts";
import { canonical, type Domain, engine, type Json } from "@agentrail/core";
import { openSqlite } from "@agentrail/store";
import { describe, expect, it } from "vitest";
import {
  type AutonomyPolicy,
  type AutonomyState,
  createAutonomyProjection,
  decisionAuthoritySnapshot,
} from "../src/index.ts";
import { gitSha, hash, makeLog, userActor } from "./support.ts";

const digest = (v: unknown) => `sha256:${createHash("sha256").update(canonical(v)).digest("hex")}`;
const floor: AutonomyFloors = {
  min_runs: 2,
  human_agreement: { comparator: ">=", value: 0.5 },
  reverts_14d: 0,
  false_positives: 0,
  high_findings: 0,
  audit_sample: 0.1,
  audit_backlog_max_age: "1d",
  audit_backlog_max_count: 1,
  demote_on: ["revert", "incident", "failed_audit", "policy_tightening", "audit_backlog"],
};
const promoteWhen = { min_runs: 2, human_agreement: ">=0.5", reverts_14d: 0 };
const settings: AutonomyFields = {
  scope: { tiers: ["low"] },
  mode: "auto",
  promote_when: promoteWhen,
  audit_sample: 0.1,
  demote_on: floor.demote_on,
};
const policy: AutonomyPolicy = {
  scope: {
    tenantId: "acme",
    teamId: "eng",
    riskTier: "low",
    taskClass: "deps",
    action: "github.merge",
    policyDigest: hash(9),
  },
  behavior: {
    template: hash(1),
    agents: { dev: hash(2) },
    profiles: { dev: hash(3) },
    stages: { dev: { model: "m1", harness: "h1" } },
    rubrics: { dev: hash(4) },
    gates: { dev: hash(5) },
    contextRecords: { dev: hash(6) },
  },
  workflow: "dev.merge",
  authorityNodes: ["coord"],
  floor,
  settings,
};
const DAY = 86400000;
const start = Date.parse("2026-01-01T00:00:00Z");
const stage = { id: "review", attempt: 1 };
const bindsTo = [{ name: "change", hash: hash(7) }];
const prediction: ShadowPrediction = { wouldAutoApprove: true, vetoes: [] };

function scenario(config = policy) {
  const projection = createAutonomyProjection(config, digest);
  let state = projection.initial;
  let now = start;
  const log = makeLog("coord", start, 0);
  function emit(type: string, payload: Record<string, unknown>, human = false) {
    const stream = payload.runId ? `run:${payload.runId}` : "autonomy";
    const event = log.emit(type, stream, payload, { at: now, ...(human && { actor: userActor }) });
    const result = validate("Event", event);
    expect(result.ok ? [] : result.errors, type).toEqual([]);
    state = projection.reduce(state, event);
  }
  function tick(at: number) {
    now = at;
    emit("timer.fired", { timerId: "tick", purpose: "revert_watch" });
  }
  function promote(mode: "shadow" | "auto") {
    const fence = {
      ...state.fence,
      mode,
      transitionId: `t-${state.cutoffSeq}`,
      transitionSeq: state.fence.transitionSeq + 1,
    };
    emit("autonomy.promoted", {
      fence,
      cohort: state.cohort ?? {
        ...fallbackCohort,
        cutoffSeq: state.cutoffSeq,
        evaluatedAt: state.evaluatedAt,
      },
    });
  }
  function request(runId: string, predicted: boolean, approvalId = "ap1", binding = bindsTo) {
    emit("approval.requested", {
      runId,
      approvalId,
      stage,
      bindsTo: binding,
      policy: "review",
      quorum: [{ group: "eng", required: 1 }],
      authority: decisionAuthoritySnapshot(
        state,
        { wouldAutoApprove: predicted, vetoes: [] },
        state,
      ),
    });
  }
  function pair(runId: string, predicted: boolean, accept: boolean, land = true) {
    request(runId, predicted);
    emit(
      "approval.decided",
      {
        runId,
        approvalId: "ap1",
        bindsTo,
        decision: accept ? "approve" : "reject",
        comment: "reviewed change",
        channel: "web",
      },
      true,
    );
    if (accept) {
      emit("approval.satisfied", { runId, approvalId: "ap1", bindsTo });
      if (land)
        emit("change.resolved", {
          runId,
          resolution: "merged",
          headSha: gitSha(1),
          artifactHash: hash(7),
          observedVia: "poll",
        });
    }
  }
  function earn() {
    promote("shadow");
    pair("r_a", false, false);
    pair("r_b", false, false);
    promote("auto");
  }
  function sampled(runId: string, fence: AuthorityFence = state.fence, queued = false) {
    const common = { runId, approvalId: "ap2", stage };
    emit("approval.auto_approved", {
      ...common,
      bindsTo,
      policy: "review",
      sampledForAudit: true,
      authority: { ...fence, shadowPrediction: prediction },
    });
    const effect = {
      runId,
      effect: policy.scope.action,
      kind: "effector",
      idempotencyKey: `${runId}:merge:1:github.merge`,
    };
    emit("effect.requested", { ...common, ...effect, artifactHash: hash(7) });
    const event = log.emit(
      "effect.succeeded",
      `run:${runId}`,
      { ...effect, ...(queued && { result: { status: "queued" } }) },
      {
        at: now,
        actor: { kind: "effector", name: effect.effect, approvalId: "ap2" },
      },
    );
    expect(validate("Event", event).ok).toBe(true);
    state = projection.reduce(state, event);
  }
  function audit(outcome: "pass" | "fail") {
    const entry = Object.values(state.audits)[0];
    if (!entry) throw Error("missing audit");
    const { enqueuedAt: _, ...p } = entry;
    emit("autonomy.audit_completed", { ...p, stage, outcome, reason: "reviewed" }, true);
  }
  tick(start);
  return {
    get state() {
      return state;
    },
    emit,
    tick,
    promote,
    pair,
    request,
    earn,
    sampled,
    audit,
    log,
    projection,
  };
}
const fallbackCohort = {
  evaluatedAt: new Date(start).toISOString(),
  cutoffSeq: 0,
  cohortDigest: hash(8),
  eligibleRuns: 0,
  agreements: 0,
  excludedRuns: 0,
  reverts14d: 0,
  falsePositives: 0,
  highFindings: 0,
  thresholds: floor,
};

describe("earned authority", () => {
  for (const [label, overrides] of Object.entries({
    min_runs: { promote_when: { ...promoteWhen, min_runs: 1 } },
    agreement: { promote_when: { ...promoteWhen, human_agreement: ">0" } },
    reverts: { promote_when: { ...promoteWhen, reverts_14d: 1 } },
    sample: { audit_sample: 0 },
    demotion: { demote_on: ["revert"] },
    missing: { promote_when: { min_runs: 2 } },
  }))
    it(`refuses weak or missing ${label}`, () => {
      const s = scenario({ ...policy, settings: { ...settings, ...overrides } as AutonomyFields });
      s.earn();
      expect(s.state.fence.mode).toBe("approve");
    });
  it("requires finite backlog limits, team floors, and every demotion trigger", () => {
    for (const f of [
      undefined,
      { ...floor, audit_backlog_max_age: `${"9".repeat(310)}d` },
      { ...floor, demote_on: floor.demote_on.slice(1) },
    ]) {
      const { floor: _, ...without } = policy;
      const s = scenario({ ...without, ...(f && { floor: f }) });
      s.earn();
      expect(s.state.fence.mode).toBe("approve");
    }
  });
  for (const [literal, expected] of [
    [">=0.5", true],
    [">0.5", false],
    [">=0.50000000000000000001", false],
  ] as const)
    it(`evaluates agreement ${literal} literally at maturity`, () => {
      const s = scenario({
        ...policy,
        settings: {
          ...settings,
          promote_when: { ...promoteWhen, human_agreement: literal },
        },
      });
      s.promote("shadow");
      s.pair("r_a", false, false);
      s.pair("r_b", false, true);
      s.tick(start + 14 * DAY - 1);
      expect(s.state.cohort?.eligibleRuns).toBe(1);
      s.tick(start + 14 * DAY);
      expect(s.state.cohort?.eligibleRuns).toBe(2);
      expect(s.state.eligible).toBe(expected);
      s.promote("auto");
      expect(s.state.fence.mode).toBe(expected ? "auto" : "shadow");
    });
  it("refuses equality when the team requires strictly greater agreement", () => {
    const s = scenario({
      ...policy,
      floor: { ...floor, human_agreement: { comparator: ">", value: 0.5 } },
    });
    s.earn();
    expect(s.state.fence.mode).toBe("approve");
  });
  it("blocks an always-approve predictor on one human decline", () => {
    const s = scenario();
    s.promote("shadow");
    s.pair("r_a", true, true);
    s.pair("r_b", true, false);
    s.tick(start + 14 * DAY);
    s.promote("auto");
    expect(s.state.cohort).toMatchObject({ eligibleRuns: 2, agreements: 1, falsePositives: 1 });
    expect(s.state.fence.mode).toBe("shadow");
  });
  it("includes high findings recorded before the shadow prediction", () => {
    const s = scenario();
    s.emit("gate.result_recorded", {
      runId: "r_a",
      stage,
      passId: "p1",
      gate: "review",
      kind: "command",
      enforcement: "advisory",
      result: "pass",
      artifactHash: hash(7),
      definitionDigest: hash(1),
      cached: false,
      evidence: [],
      findings: [{ severity: "high", message: "regression" }],
    });
    s.earn();
    expect(s.state.cohort?.highFindings).toBe(1);
    expect(s.state.eligible).toBe(false);
  });
  it("excludes duplicated and unknown outcomes and blocks missing coverage", () => {
    const s = scenario();
    s.promote("shadow");
    s.pair("r_a", false, false);
    s.pair("r_b", false, false);
    s.request("r_unknown", true);
    s.emit(
      "approval.decided",
      {
        runId: "r_b",
        approvalId: "ap1",
        bindsTo,
        decision: "reject",
        comment: "reviewed change",
        channel: "web",
      },
      true,
    );
    expect(s.state.cohort).toMatchObject({ eligibleRuns: 1, excludedRuns: 2 });
    expect(s.state.eligible).toBe(false);
  });
  for (const name of ["revert", "incident", "failed_audit", "policy_tightening"])
    it(`starts a fresh epoch on ${name}`, () => {
      const s = scenario();
      s.earn();
      const old = s.state.fence;
      expect(old.mode).toBe("auto");
      if (name === "revert") s.emit("change.reverted", { runId: "r_a", detectedBy: "observer" });
      if (name === "incident")
        s.emit(
          "autonomy.incident_recorded",
          {
            runId: "r_a",
            stage,
            scopeKey: old.scopeKey,
            effect: policy.scope.action,
            artifactHash: hash(7),
            incidentRef: "inc1",
            reason: "regression",
          },
          true,
        );
      if (name === "failed_audit") {
        s.sampled("r_c");
        s.audit("fail");
      }
      if (name === "policy_tightening")
        s.emit("autonomy.demoted", {
          fence: {
            ...old,
            mode: "approve",
            epoch: 1,
            transitionSeq: old.transitionSeq + 1,
            transitionId: "t-policy",
          },
          reason: name,
          evidenceId: "policy-change",
        });
      expect(s.state.fence).toMatchObject({ mode: "approve", epoch: 1 });
      expect(s.state.cohort?.eligibleRuns).toBe(0);
    });
  for (const limit of ["age", "count"])
    it(`carries open audits across epochs and pauses on ${limit}`, () => {
      const s = scenario();
      s.earn();
      const fence = s.state.fence;
      s.sampled("r_one");
      s.emit("change.reverted", { runId: "r_a", detectedBy: "observer" });
      s.promote("shadow");
      s.pair("r_new1", false, false);
      s.pair("r_new2", false, false);
      s.promote("auto");
      expect(s.state.fence.mode).toBe("auto");
      if (limit === "age") {
        s.tick(start + DAY);
        expect(s.state.backlogPaused).toBe(false);
        s.tick(start + DAY + 1);
      } else s.sampled("r_two", s.state.fence);
      expect(s.state.backlogPaused).toBe(true);
      expect(s.state.fence).toMatchObject({ mode: "approve", epoch: fence.epoch + 2 });
      s.audit("pass");
      expect(s.state.backlogPaused).toBe(false);
      s.promote("auto");
      expect(s.state.fence.mode).toBe("approve");
    });
  for (const behavior of [
    { stages: { dev: { model: "m2", harness: "h1" } } },
    { stages: { dev: { model: "m1", harness: "h2" } } },
    { profiles: { dev: hash(9) } },
    { contextRecords: { dev: hash(8) } },
  ] satisfies Partial<BehavioralConfig>[])
    it(`resets authority when ${JSON.stringify(behavior)} changes`, () => {
      const s = scenario();
      s.earn();
      const p = createAutonomyProjection(
        { ...policy, behavior: { ...policy.behavior, ...behavior } },
        digest,
      );
      const rebuilt = s.log.events.reduce(p.reduce, p.initial);
      expect(rebuilt.fence.scopeKey).not.toBe(s.state.fence.scopeKey);
      expect(rebuilt.fence.mode).toBe("approve");
      expect(rebuilt.cohort?.eligibleRuns).toBe(0);
    });
  it("pins snapshot to a current cut and denies action vetoes", () => {
    const s = scenario();
    s.earn();
    expect(decisionAuthoritySnapshot(s.state, prediction, s.state)).toEqual({
      ...s.state.fence,
      shadowPrediction: prediction,
    });
    expect(
      decisionAuthoritySnapshot(s.state, prediction, {
        ...s.state,
        cutoffSeq: s.state.cutoffSeq + 1,
      }).mode,
    ).toBe("approve");
    expect(
      decisionAuthoritySnapshot(
        s.state,
        { wouldAutoApprove: false, vetoes: ["protected"] },
        s.state,
      ).mode,
    ).toBe("approve");
  });
  it("queues a selected merge for audit exactly once when it lands", () => {
    const s = scenario();
    s.earn();
    s.sampled("r_queue", s.state.fence, true);
    expect(Object.keys(s.state.audits)).toHaveLength(0);
    const merged = {
      runId: "r_queue",
      resolution: "merged",
      headSha: gitSha(7),
      artifactHash: hash(7),
      observedVia: "poll",
    };
    s.emit("change.resolved", merged);
    expect(Object.keys(s.state.audits)).toHaveLength(1);
    s.audit("pass");
    s.emit("change.resolved", merged);
    expect(Object.keys(s.state.audits)).toHaveLength(0);
  });
  it("keeps a shadow false positive when a human requests changes and approves a revision", () => {
    const s = scenario();
    const runId = "r_revised";
    s.promote("shadow");
    s.pair("r_other", false, false);
    s.request(runId, true);
    s.emit(
      "approval.decided",
      {
        runId,
        approvalId: "ap1",
        bindsTo,
        decision: "request_changes",
        channel: "web",
        comment: "revise",
      },
      true,
    );
    const revision = { runId, approvalId: "ap2", bindsTo: [{ name: "change", hash: hash(8) }] };
    s.request(runId, true, revision.approvalId, revision.bindsTo);
    s.emit("approval.decided", { ...revision, decision: "approve", channel: "web" }, true);
    s.emit("approval.satisfied", revision);
    s.emit("change.resolved", {
      runId,
      resolution: "merged",
      artifactHash: hash(8),
      headSha: gitSha(8),
      observedVia: "poll",
    });
    s.tick(start + 15 * DAY);
    expect(s.state.cohort).toMatchObject({ eligibleRuns: 2, agreements: 1, falsePositives: 1 });
    s.promote("auto");
    expect(s.state.fence.mode).toBe("shadow");
  });
  it("preserves an independent decline after the pull request closes", () => {
    const s = scenario();
    s.promote("shadow");
    s.pair("r_closed", false, false);
    s.emit("change.resolved", {
      runId: "r_closed",
      resolution: "closed",
      headSha: gitSha(1),
      observedVia: "poll",
    });
    s.pair("r_other", false, false);
    s.promote("auto");
    expect(s.state.fence.mode).toBe("auto");
  });
  it("counts only a final independent decision on the predicted binding", () => {
    const s = scenario();
    s.promote("shadow");
    s.request("r_retry", false);
    s.emit(
      "approval.decided",
      {
        runId: "r_retry",
        approvalId: "ap1",
        bindsTo,
        decision: "request_changes",
        channel: "web",
        comment: "new artifact required",
      },
      true,
    );
    s.request("r_mismatch", true);
    s.emit(
      "approval.decided",
      {
        runId: "r_mismatch",
        approvalId: "ap1",
        bindsTo: [{ name: "change", hash: hash(4) }],
        decision: "approve",
        channel: "web",
      },
      true,
    );
    expect(s.state.cohort).toMatchObject({ eligibleRuns: 0, excludedRuns: 2 });
  });
  it("deduplicates journal deliveries and refuses gaps in the observed history", () => {
    const s = scenario();
    s.earn();
    const replay = s.log.events
      .flatMap((e) => [e, e])
      .reduce(s.projection.reduce, s.projection.initial);
    expect(replay).toEqual(s.state);
    expect(() => s.log.events.slice(1).reduce(s.projection.reduce, s.projection.initial)).toThrow(
      "sequence gap",
    );
  });
  it("imports neither approval credit nor evaluation time from a peer history", () => {
    const s = scenario();
    s.earn();
    const replica = makeLog("peer", start + 20 * DAY, 0);
    const foreign = s.log.events.map((e) =>
      replica.emit(e.type, e.stream, e.payload, { actor: e.actor }),
    );
    const row = foreign.reduce(s.projection.reduce, s.projection.initial);
    expect(row.fence.mode).toBe("approve");
    expect(row.cohort?.eligibleRuns).toBe(0);
    expect(row.evaluatedAt).toBe(s.projection.initial.evaluatedAt);
  });
  it("records an immature cohort's linked revert immediately", () => {
    const s = scenario();
    s.promote("shadow");
    s.pair("r_a", true, true);
    s.tick(start + DAY);
    s.emit("change.reverted", { runId: "r_a", detectedBy: "observer" });
    expect(s.state.fence).toMatchObject({ mode: "approve", epoch: 1 });
    expect(s.state.transitionCohort).toMatchObject({
      eligibleRuns: 0,
      reverts14d: 1,
      cutoffSeq: s.state.cutoffSeq,
    });
  });
  it("rejects a stale cohort even when an earlier cut qualified", () => {
    const s = scenario();
    s.promote("shadow");
    s.pair("r_a", false, false);
    s.pair("r_b", false, false);
    const cohort = s.state.cohort;
    s.pair("r_c", true, false);
    s.emit("autonomy.promoted", {
      cohort,
      fence: {
        ...s.state.fence,
        mode: "auto",
        transitionId: "stale",
        transitionSeq: s.state.fence.transitionSeq + 1,
      },
    });
    expect(s.state.fence.mode).toBe("shadow");
  });
  it("fences approvals on switch activation and starts fresh when cleared", () => {
    const s = scenario();
    s.earn();
    for (const [index, target] of [
      { kind: "workflow", tenantId: "acme", teamId: "eng", workflow: policy.workflow },
      { kind: "global" },
    ].entries()) {
      s.emit(
        "autonomy.switch_changed",
        { target, generation: 1, enabled: true, reason: "pause" },
        true,
      );
      expect(s.state.fence.mode).toBe("approve");
      s.promote("shadow");
      expect(s.state.fence.mode).toBe("approve");
      s.emit(
        "autonomy.switch_changed",
        { target, generation: 2, enabled: false, reason: "resume" },
        true,
      );
      expect(s.state.fence.epoch).toBe(2 * (index + 1));
    }
    expect(s.state.fence).toMatchObject({ teamSwitchGen: 2, globalSwitchGen: 2, mode: "approve" });
  });
  it("replays mixed history through the same transactional SQLite projection", async () => {
    const s = scenario();
    s.emit("approval.requested", {
      runId: "r_old",
      stage,
      approvalId: "ap1",
      bindsTo,
      policy: "review",
      quorum: [{ group: "eng", required: 1 }],
      wouldAutoApprove: true,
    });
    s.earn();
    expect(s.state.fence.mode).toBe("auto");
    const open = (
      process.versions.bun
        ? await import("@agentrail/store/sqlite-bun")
        : await import("@agentrail/store/sqlite-node")
    ).open;
    const store = await openSqlite(open, ":memory:");
    type Body = { type: string; typeVersion: number; payload: Json };
    const domain: Domain<Body, { authority: AutonomyState }> = {
      projections: { authority: s.projection },
      accepts: (e: EventEnvelope) => validate("Event", e).ok,
      decide: (c) => [c.body],
    };
    const writer = engine(store, "coord", domain, () => start);
    try {
      for (const e of s.log.events)
        expect(
          await writer.handle({
            key: e.id,
            stream: e.stream,
            actor: e.actor,
            body: { type: e.type, typeVersion: 1, payload: e.payload as Json },
          }),
        ).toMatchObject({ ok: true });
      const row = (await writer.projections("autonomy")).authority;
      expect(row).toEqual(s.state);
      expect((await writer.replay()).matches).toBe(true);
    } finally {
      await store.close();
    }
  });
});
