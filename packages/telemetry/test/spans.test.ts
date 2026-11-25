import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { Actor, EventEnvelope, EventId } from "@agentrail/contracts";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { parseAllDocuments } from "yaml";
import { spanIdForEvent, spansFromEvents, traceIdForRun } from "../src/index.ts";

const repoRoot = fileURLToPath(new URL("../../../", import.meta.url));

function readYamlEvents(relPath: string): EventEnvelope[] {
  return parseAllDocuments(readFileSync(`${repoRoot}${relPath}`, "utf8")).map(
    (doc) => doc.toJS() as EventEnvelope,
  );
}

const SYSTEM: Actor = { kind: "system", component: "test" };
const USER: Actor = { kind: "user", id: "alice" };
const HASH_A = `sha256:${"a".repeat(64)}`;
const HASH_B = `sha256:${"b".repeat(64)}`;

function makeLog(node = "coord-1", startMs = Date.parse("2026-11-24T12:00:00.000Z")) {
  let seq = 0;
  let now = startMs;
  const events: EventEnvelope[] = [];
  const emit = (
    type: string,
    stream: string,
    payload: unknown,
    options: { actor?: Actor; at?: number } = {},
  ): EventEnvelope => {
    seq += 1;
    now = options.at ?? now + 1000;
    const ev: EventEnvelope = {
      id: `${node}:${seq}` as EventId,
      node,
      seq,
      hlc: `${String(now).padStart(15, "0")}:0000:${node}`,
      type,
      typeVersion: 1,
      stream,
      actor: options.actor ?? SYSTEM,
      occurredAt: new Date(now).toISOString(),
      payload,
    };
    events.push(ev);
    return ev;
  };
  return { emit, events };
}

describe("spansFromEvents", () => {
  describe("recorded run-lifecycle.yaml", () => {
    const events = readYamlEvents("examples/events/run-lifecycle.yaml");
    const spans = spansFromEvents(events);
    const byId = new Map(spans.map((s) => [s.spanId, s]));

    it("produces one trace with the expected span hierarchy and attributes", () => {
      const expectedTraceId = traceIdForRun("r_8f2c");
      expect(expectedTraceId).toMatch(/^[0-9a-f]{32}$/);
      expect(new Set(spans.map((s) => s.traceId))).toEqual(new Set([expectedTraceId]));

      const root = spans.find((s) => s.parentSpanId === undefined);
      expect(root).toBeDefined();
      expect(root?.name).toBe("run.dev.issue-to-pr");
      expect(root?.spanId).toBe(spanIdForEvent("coord-a:3", "run"));
      expect(root?.status).toEqual({ code: "ok" });
      expect(root?.attributes).toMatchObject({
        "factory.run.id": "r_8f2c",
        "factory.work_item.id": "w_482",
        "factory.workflow.name": "dev.issue-to-pr",
        "factory.workflow.version": 7,
        "factory.run.status": "succeeded",
        "factory.run.risk_tier": "low",
        "factory.run.cost_usd": 2.1,
        "gen_ai.usage.input_tokens": 417_200,
        "gen_ai.usage.output_tokens": 10_210,
      });
      expect(root?.events?.some((e) => e.name === "stage.skipped")).toBe(true);

      // Triage attempt 1
      const triage = spans.find((s) => s.name === "stage.triage");
      expect(triage).toBeDefined();
      expect(triage?.parentSpanId).toBe(root?.spanId);
      expect(triage?.status).toEqual({ code: "ok" });
      expect(triage?.attributes).toMatchObject({
        "factory.stage.id": "triage",
        "factory.stage.attempt": 1,
        "factory.stage.harness": "claude-code",
        "factory.stage.model": "anthropic/claude-haiku-5-5",
        "factory.stage.cost_usd": 0.04,
      });

      // Implement has TWO attempt spans (retry after gate failure)
      const implementAttempts = spans
        .filter((s) => s.name === "stage.implement")
        .sort(
          (a, b) =>
            Number(a.attributes["factory.stage.attempt"]) -
            Number(b.attributes["factory.stage.attempt"]),
        );
      expect(implementAttempts).toHaveLength(2);
      const [imp1, imp2] = implementAttempts;
      expect(imp1?.parentSpanId).toBe(root?.spanId);
      expect(imp1?.attributes["factory.stage.attempt"]).toBe(1);
      expect(imp1?.attributes["factory.stage.harness"]).toBe("claude-code");
      expect(imp1?.attributes["factory.stage.model"]).toBe("anthropic/claude-opus-5-5");
      expect(imp1?.status.code).toBe("error");

      expect(imp2?.parentSpanId).toBe(root?.spanId);
      expect(imp2?.attributes["factory.stage.attempt"]).toBe(2);
      expect(imp2?.attributes["factory.stage.harness"]).toBe("claude-code");
      expect(imp2?.attributes["factory.stage.model"]).toBe("anthropic/claude-opus-5-5");
      expect(imp2?.attributes["factory.stage.cost_usd"]).toBe(2.06);
      expect(imp2?.status).toEqual({ code: "ok" });
      expect(imp1?.spanId).not.toBe(imp2?.spanId);

      // Gate passes under their respective implement attempts
      const passes = spans.filter((s) => s.name === "gate.pass");
      expect(passes).toHaveLength(2);
      const gp1 = passes.find((s) => s.attributes["factory.gate.pass_id"] === "gp_1");
      const gp2 = passes.find((s) => s.attributes["factory.gate.pass_id"] === "gp_2");
      expect(gp1?.parentSpanId).toBe(imp1?.spanId);
      expect(gp1?.status.code).toBe("error");
      expect(gp1?.attributes["factory.gate.pass_outcome"]).toBe("failed");
      expect(gp1?.attributes["factory.gate.stopped_at"]).toBe("tests");

      expect(gp2?.parentSpanId).toBe(imp2?.spanId);
      expect(gp2?.status).toEqual({ code: "ok" });
      expect(gp2?.attributes["factory.gate.pass_outcome"]).toBe("satisfied");

      // Individual gates under their respective gate passes
      const gp1Gates = spans.filter((s) => s.parentSpanId === gp1?.spanId);
      expect(gp1Gates.map((s) => s.name)).toEqual(["gate.tests"]);
      expect(gp1Gates[0]?.status.code).toBe("error");
      expect(gp1Gates[0]?.attributes["factory.gate.result"]).toBe("fail");
      expect(
        BigInt(gp1Gates[0]?.endTimeUnixNano ?? "0") - BigInt(gp1Gates[0]?.startTimeUnixNano ?? "0"),
      ).toBe(94_000n * 1_000_000n);

      const gp2Gates = spans.filter((s) => s.parentSpanId === gp2?.spanId);
      expect(gp2Gates.map((s) => s.name).sort()).toEqual([
        "gate.ai_review",
        "gate.diff_limits",
        "gate.fail_to_pass",
        "gate.tests",
      ]);
      const aiReview = gp2Gates.find((s) => s.name === "gate.ai_review");
      expect(aiReview?.attributes["factory.gate.judge_model"]).toBe("openai/gpt-6.2-sol");
      expect(aiReview?.attributes["factory.gate.result"]).toBe("fail");

      // Approval wait
      const approval = spans.find((s) => s.name === "approval.wait");
      expect(approval).toBeDefined();
      expect(approval?.parentSpanId).toBe(root?.spanId);
      expect(approval?.status).toEqual({ code: "ok" });
      expect(approval?.attributes).toMatchObject({
        "factory.approval.id": "ap_01",
        "factory.approval.policy": "one",
        "factory.approval.decision": "approve",
        "factory.approval.channel": "web",
        "factory.approval.outcome": "satisfied",
      });

      // Effect span
      const effect = spans.find((s) => s.name === "effect.github.merge_pull_request");
      expect(effect).toBeDefined();
      expect(effect?.kind).toBe("client");
      expect(effect?.parentSpanId).toBe(root?.spanId);
      expect(effect?.status).toEqual({ code: "ok" });
      expect(effect?.attributes).toMatchObject({
        "factory.effect.name": "github.merge_pull_request",
        "factory.effect.kind": "effector",
        "factory.effect.external_url": "https://github.com/acme/web/pull/913",
        "factory.effect.outcome": "succeeded",
      });

      // Every non-root span has a valid parent in the same trace.
      for (const span of spans) {
        if (span.parentSpanId !== undefined) {
          expect(byId.has(span.parentSpanId)).toBe(true);
        }
        expect(BigInt(span.endTimeUnixNano)).toBeGreaterThanOrEqual(BigInt(span.startTimeUnixNano));
      }
    });

    it("produces identical spans and ids across repeated calls and reversed input order", () => {
      const again = spansFromEvents(events);
      const reversed = spansFromEvents([...events].reverse());
      expect(again).toEqual(spans);
      expect(reversed).toEqual(spans);
    });
  });

  it("handles partial exception logs (fanout-and-exceptions.yaml) without broken parents", () => {
    const events = readYamlEvents("examples/events/fanout-and-exceptions.yaml");
    const spans = spansFromEvents(events);
    expect(spans.length).toBeGreaterThan(0);
    const ids = new Set(spans.map((s) => `${s.traceId}:${s.spanId}`));
    for (const s of spans) {
      if (s.parentSpanId !== undefined) {
        expect(ids.has(`${s.traceId}:${s.parentSpanId}`)).toBe(true);
      }
      expect(BigInt(s.endTimeUnixNano)).toBeGreaterThanOrEqual(BigInt(s.startTimeUnixNano));
    }
    const autoApproved = spans.find((s) => s.attributes["factory.approval.id"] === "ap_11");
    expect(autoApproved?.status).toEqual({ code: "ok" });
    expect(autoApproved?.attributes["factory.approval.auto_approved"]).toBe(true);
    const failedOutbox = spans.find((s) => s.name === "effect.sandbox.provision");
    expect(failedOutbox?.status).toEqual({
      code: "error",
      message: "The sandbox provider returned 503.",
    });
  });

  it("produces two distinct stage attempt spans when a retry emits explicit stage.started", () => {
    const log = makeLog();
    const runId = "r_retry1";
    const stream = `run:${runId}`;
    log.emit("run.created", stream, {
      runId,
      workItemId: "w_1",
      template: { name: "dev.issue-to-pr", version: 1, digest: HASH_A },
      configDigest: HASH_B,
      initiator: { kind: "user", id: "alice" },
    });
    const s1 = log.emit("stage.started", stream, {
      runId,
      stage: { id: "implement", attempt: 1 },
      kind: "agent",
      harness: "codex",
      model: "openai/gpt-6.2-sol",
    });
    log.emit("stage.completed", stream, {
      runId,
      stage: { id: "implement", attempt: 1 },
      outcome: "failed",
      usage: { costUsd: 0.4 },
      error: { code: "tests_failed", message: "2 tests failed" },
    });
    log.emit("stage.retry_scheduled", stream, {
      runId,
      stage: { id: "implement", attempt: 2 },
      cause: "gate_failed",
      gate: "tests",
      retriesUsed: 1,
      retriesMax: 2,
    });
    const s2 = log.emit("stage.started", stream, {
      runId,
      stage: { id: "implement", attempt: 2 },
      kind: "agent",
      harness: "codex",
      model: "openai/gpt-6.2-sol",
    });
    log.emit("stage.completed", stream, {
      runId,
      stage: { id: "implement", attempt: 2 },
      outcome: "succeeded",
      usage: { costUsd: 0.6 },
    });
    log.emit("run.status_changed", stream, { runId, from: "running", to: "succeeded" });

    const spans = spansFromEvents(log.events);
    const attempts = spans.filter((s) => s.name === "stage.implement");
    expect(attempts).toHaveLength(2);
    expect(attempts[0]?.spanId).toBe(spanIdForEvent(s1.id, "stage"));
    expect(attempts[0]?.attributes["factory.stage.attempt"]).toBe(1);
    expect(attempts[0]?.status).toEqual({ code: "error", message: "2 tests failed" });
    expect(attempts[1]?.spanId).toBe(spanIdForEvent(s2.id, "stage"));
    expect(attempts[1]?.attributes["factory.stage.attempt"]).toBe(2);
    expect(attempts[1]?.attributes["factory.stage.retry_cause"]).toBe("gate_failed");
    expect(attempts[1]?.status).toEqual({ code: "ok" });

    const root = spans.find((s) => s.parentSpanId === undefined);
    expect(root?.attributes["factory.run.cost_usd"]).toBe(1);
  });

  it("handles verify-only runs, multiple runs, error outcomes, waivers, and approvals", () => {
    const log = makeLog();

    // Run 1: verify-only PR with inconclusive resolved + merged
    const r1 = "r_ver1";
    log.emit("run.created", `run:${r1}`, {
      runId: r1,
      workItemId: "w_v1",
      template: { name: "verify.pull-request", version: 1, digest: HASH_A },
      configDigest: HASH_B,
      initiator: { kind: "system", id: "intake" },
    });
    log.emit("gate.pass_started", `run:${r1}`, {
      runId: r1,
      stage: { id: "verify", attempt: 1 },
      passId: "gp_v1",
      trigger: "verify_only",
      artifactHash: HASH_A,
      gates: ["judge"],
    });
    log.emit("gate.result_recorded", `run:${r1}`, {
      runId: r1,
      stage: { id: "verify", attempt: 1 },
      passId: "gp_v1",
      gate: "judge",
      kind: "llm_judge",
      enforcement: "soft_mandatory",
      result: "inconclusive",
      artifactHash: HASH_A,
      definitionDigest: HASH_B,
      cached: false,
      evidence: [],
    });
    log.emit(
      "gate.inconclusive_resolved",
      `run:${r1}`,
      {
        runId: r1,
        stage: { id: "verify", attempt: 1 },
        gate: "judge",
        artifactHash: HASH_A,
        resolution: "pass",
        reason: "Looks good after manual check.",
      },
      { actor: USER },
    );
    log.emit("gate.pass_completed", `run:${r1}`, {
      runId: r1,
      stage: { id: "verify", attempt: 1 },
      passId: "gp_v1",
      artifactHash: HASH_A,
      outcome: "satisfied",
    });
    log.emit("change.resolved", `run:${r1}`, {
      runId: r1,
      resolution: "merged",
      headSha: "a".repeat(40),
      observedVia: "poll",
    });

    // Run 2: failed effect and rejected approval
    const r2 = "r_err2";
    log.emit("run.created", `run:${r2}`, {
      runId: r2,
      workItemId: "w_e2",
      template: { name: "dev.issue-to-pr", version: 1, digest: HASH_A },
      configDigest: HASH_B,
      initiator: { kind: "user", id: "bob" },
    });
    log.emit("approval.requested", `run:${r2}`, {
      runId: r2,
      stage: { id: "review", attempt: 1 },
      approvalId: "ap_err",
      policy: "one",
      bindsTo: [{ name: "change", hash: HASH_A }],
      quorum: [{ group: "default", required: 1 }],
    });
    log.emit(
      "approval.decided",
      `run:${r2}`,
      {
        runId: r2,
        approvalId: "ap_err",
        decision: "reject",
        bindsTo: [{ name: "change", hash: HASH_A }],
        channel: "web",
        comment: "Wrong approach.",
      },
      { actor: USER },
    );
    log.emit("effect.requested", `run:${r2}`, {
      runId: r2,
      stage: { id: "comment", attempt: 1 },
      idempotencyKey: `${r2}:comment:1:github.comment`,
      effect: "github.comment",
      kind: "outbox",
    });
    log.emit("effect.failed", `run:${r2}`, {
      runId: r2,
      idempotencyKey: `${r2}:comment:1:github.comment`,
      effect: "github.comment",
      kind: "outbox",
      error: { code: "rate_limited", message: "GitHub API 429" },
      retryable: true,
    });
    log.emit("run.status_changed", `run:${r2}`, {
      runId: r2,
      from: "awaiting_approval",
      to: "rejected",
      reason: "approval_rejected",
    });

    const spans = spansFromEvents(log.events);
    const r1Spans = spans.filter((s) => s.traceId === traceIdForRun(r1));
    const r2Spans = spans.filter((s) => s.traceId === traceIdForRun(r2));

    expect(r1Spans.find((s) => !s.parentSpanId)?.status).toEqual({ code: "ok" });
    const judgeSpan = r1Spans.find((s) => s.name === "gate.judge");
    expect(judgeSpan?.status).toEqual({ code: "ok" });
    expect(judgeSpan?.attributes["factory.gate.resolution"]).toBe("pass");

    expect(r2Spans.find((s) => !s.parentSpanId)?.status).toEqual({
      code: "error",
      message: "approval_rejected",
    });
    expect(r2Spans.find((s) => s.name === "approval.wait")?.status).toEqual({
      code: "error",
      message: "Wrong approach.",
    });
    expect(r2Spans.find((s) => s.name === "effect.github.comment")?.status).toEqual({
      code: "error",
      message: "GitHub API 429",
    });
  });

  describe("property tests", () => {
    it("guarantees valid W3C hex ids, valid parent links, ordered times, and permutation invariance", () => {
      const hex32 = /^[0-9a-f]{32}$/;
      const hex16 = /^[0-9a-f]{16}$/;
      const zero32 = "0".repeat(32);
      const zero16 = "0".repeat(16);

      fc.assert(
        fc.property(
          fc.array(
            fc.record({
              runIdx: fc.integer({ min: 1, max: 3 }),
              cost: fc.double({ min: 0, max: 50, noNaN: true, noDefaultInfinity: true }),
              retries: fc.integer({ min: 0, max: 2 }),
              gatePass: fc.boolean(),
            }),
            { minLength: 1, maxLength: 4 },
          ),
          fc.integer({ min: 0, max: 10_000 }),
          (specs, seed) => {
            const log = makeLog("n1");
            for (let i = 0; i < specs.length; i++) {
              const spec = specs[i];
              if (!spec) continue;
              const runId = `r_${spec.runIdx}_${i}`;
              const stream = `run:${runId}`;
              log.emit("run.created", stream, {
                runId,
                workItemId: `w_${i}`,
                template: { name: "dev.issue-to-pr", version: 1, digest: HASH_A },
                configDigest: HASH_B,
                initiator: { kind: "system", id: "test" },
              });
              for (let attempt = 1; attempt <= spec.retries + 1; attempt++) {
                log.emit("stage.started", stream, {
                  runId,
                  stage: { id: "implement", attempt },
                  kind: "agent",
                  harness: "claude-code",
                  model: "anthropic/claude-sonnet-5-5",
                });
                log.emit("gate.pass_started", stream, {
                  runId,
                  stage: { id: "implement", attempt },
                  passId: `gp_${i}_${attempt}`,
                  trigger: "submit",
                  artifactHash: HASH_A,
                  gates: ["tests"],
                });
                log.emit("gate.result_recorded", stream, {
                  runId,
                  stage: { id: "implement", attempt },
                  passId: `gp_${i}_${attempt}`,
                  gate: "tests",
                  kind: "command",
                  enforcement: "hard_mandatory",
                  result: spec.gatePass ? "pass" : "fail",
                  artifactHash: HASH_A,
                  definitionDigest: HASH_B,
                  cached: false,
                  durationMs: 500,
                  evidence: [],
                });
                log.emit("gate.pass_completed", stream, {
                  runId,
                  stage: { id: "implement", attempt },
                  passId: `gp_${i}_${attempt}`,
                  artifactHash: HASH_A,
                  outcome: spec.gatePass ? "satisfied" : "failed",
                });
                log.emit("stage.completed", stream, {
                  runId,
                  stage: { id: "implement", attempt },
                  outcome: spec.gatePass ? "succeeded" : "failed",
                  usage: { costUsd: spec.cost },
                });
              }
              log.emit("run.status_changed", stream, {
                runId,
                from: "running",
                to: spec.gatePass ? "succeeded" : "failed",
              });
            }

            const spans = spansFromEvents(log.events);
            const shuffled = [...log.events].sort(
              (a, b) => ((a.seq * 31 + seed) % 97) - ((b.seq * 31 + seed) % 97),
            );
            expect(spansFromEvents(shuffled)).toEqual(spans);

            const byTrace = new Map<string, Set<string>>();
            for (const s of spans) {
              expect(s.traceId).toMatch(hex32);
              expect(s.traceId).not.toBe(zero32);
              expect(s.spanId).toMatch(hex16);
              expect(s.spanId).not.toBe(zero16);
              expect(BigInt(s.endTimeUnixNano)).toBeGreaterThanOrEqual(BigInt(s.startTimeUnixNano));
              const ids = byTrace.get(s.traceId) ?? new Set<string>();
              expect(ids.has(s.spanId)).toBe(false);
              ids.add(s.spanId);
              byTrace.set(s.traceId, ids);
            }
            for (const s of spans) {
              if (s.parentSpanId !== undefined) {
                expect(byTrace.get(s.traceId)?.has(s.parentSpanId)).toBe(true);
              }
            }
          },
        ),
      );
    });
  });
});
