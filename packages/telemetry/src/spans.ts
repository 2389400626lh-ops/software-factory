/**
 * Derives OpenTelemetry traces and span trees purely from the catalog event log.
 *
 * One trace per run (`traceIdForRun(runId)`):
 * - Root span: the run (`run.<workflow>` or `run`)
 * - Child spans of the run:
 *   - each stage attempt (`stage.<stageId>`)
 *   - standalone gate passes, approvals, or effects whose stage has no stage span
 * - Child spans of a stage attempt:
 *   - gate passes (`gate.pass`), which in turn parent each gate execution (`gate.<gateName>`)
 *   - effects (`effect.<effectName>`)
 *   - approval waits (`approval.wait`)
 *
 * Span ids are derived deterministically from the opening event id, and input events are sorted
 * by HLC before folding, so replaying the same log in any stream interleaving gives identical
 * spans.
 */

import type { EventEnvelope, FactoryEvent, StageInstance } from "@agentrail/contracts";
import { spanIdForEvent, traceIdForRun } from "./ids.ts";
import type { AttributeValue, SpanEvent, SpanStatusCode, TelemetrySpan } from "./types.ts";

const FINAL_OK_STATUSES: ReadonlySet<string> = new Set(["succeeded", "no_op"]);
const ERROR_STATUSES: ReadonlySet<string> = new Set([
  "failed",
  "rejected",
  "expired",
  "canceled",
  "rolled_back",
  "blocked",
  "stalled",
]);

type MutableSpan = {
  readonly traceId: string;
  readonly spanId: string;
  readonly parentSpanId?: string;
  name: string;
  readonly kind: TelemetrySpan["kind"];
  startNs: bigint;
  endNs: bigint;
  readonly attributes: Record<string, AttributeValue>;
  statusCode: SpanStatusCode;
  statusMessage?: string;
  readonly events: SpanEvent[];
  closed: boolean;
};

type StageMeta = {
  readonly kind?: string;
  readonly harness?: string;
  readonly model?: string;
  readonly profile?: string;
  readonly pool?: string;
  readonly runner?: string;
  readonly isolation?: string;
};

type PendingRetry = {
  readonly eventId: string;
  readonly startNs: bigint;
  readonly cause: string;
  readonly gate?: string;
  readonly retriesUsed: number;
  readonly retriesMax: number;
  readonly inherited?: StageMeta;
};

type RunTraceState = {
  readonly runId: string;
  readonly traceId: string;
  readonly root: MutableSpan;
  readonly spans: MutableSpan[];
  readonly stages: Map<string, MutableSpan>;
  readonly stageMetaBySlot: Map<string, StageMeta>;
  readonly pendingRetries: Map<string, PendingRetry>;
  readonly gatePasses: Map<string, MutableSpan>;
  readonly latestGateSpan: Map<string, MutableSpan>;
  readonly effects: Map<string, MutableSpan>;
  readonly approvals: Map<string, MutableSpan>;
  totalCostUsd: number;
  hasCost: boolean;
  totalInputTokens: number;
  hasInputTokens: boolean;
  totalOutputTokens: number;
  hasOutputTokens: boolean;
};

function compareEvents(a: EventEnvelope, b: EventEnvelope): number {
  if (a.hlc !== b.hlc) return a.hlc < b.hlc ? -1 : 1;
  if (a.occurredAt !== b.occurredAt) return a.occurredAt < b.occurredAt ? -1 : 1;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

function isoToUnixNano(iso: string): bigint {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms) || ms <= 0) return 0n;
  return BigInt(Math.trunc(ms)) * 1_000_000n;
}

function maxBigInt(a: bigint, b: bigint): bigint {
  return a >= b ? a : b;
}

function stageKey(stage: StageInstance): string {
  return `${stage.id}#${stage.attempt}#${stage.iteration ?? ""}#${stage.branch ?? ""}`;
}

function stageSlot(stage: StageInstance): string {
  return `${stage.id}#${stage.iteration ?? ""}#${stage.branch ?? ""}`;
}

function prevAttemptKey(stage: StageInstance): string {
  return `${stage.id}#${stage.attempt - 1}#${stage.iteration ?? ""}#${stage.branch ?? ""}`;
}

function gateLookupKey(stage: StageInstance, gate: string, artifactHash: string): string {
  return `${stageKey(stage)}#${gate}#${artifactHash}`;
}

function runIdOf(event: EventEnvelope): string | undefined {
  const payload = event.payload as Record<string, unknown> | undefined;
  if (payload && typeof payload.runId === "string" && payload.runId !== "") {
    return payload.runId;
  }
  if (event.type === "artifact.recorded" && payload) {
    const manifest = payload.manifest as { producedBy?: { runId?: unknown } } | undefined;
    if (typeof manifest?.producedBy?.runId === "string" && manifest.producedBy.runId !== "") {
      return manifest.producedBy.runId;
    }
  }
  return undefined;
}

function setAttr(
  attrs: Record<string, AttributeValue>,
  key: string,
  value: AttributeValue | undefined,
): void {
  if (value === undefined) return;
  if (typeof value === "number" && !Number.isFinite(value)) return;
  attrs[key] = value;
}

function setStageAttrs(attrs: Record<string, AttributeValue>, stage: StageInstance): void {
  setAttr(attrs, "factory.stage.id", stage.id);
  setAttr(attrs, "factory.stage.attempt", stage.attempt);
  setAttr(attrs, "factory.stage.iteration", stage.iteration);
  setAttr(attrs, "factory.stage.branch", stage.branch);
}

function createMutableSpan(params: {
  traceId: string;
  spanId: string;
  parentSpanId?: string;
  name: string;
  kind?: TelemetrySpan["kind"];
  startNs: bigint;
  endNs?: bigint;
  attributes?: Record<string, AttributeValue>;
}): MutableSpan {
  const endNs =
    params.endNs !== undefined ? maxBigInt(params.startNs, params.endNs) : params.startNs;
  return {
    traceId: params.traceId,
    spanId: params.spanId,
    ...(params.parentSpanId === undefined ? {} : { parentSpanId: params.parentSpanId }),
    name: params.name,
    kind: params.kind ?? "internal",
    startNs: params.startNs,
    endNs,
    attributes: { ...(params.attributes ?? {}) },
    statusCode: "unset",
    events: [],
    closed: false,
  };
}

function getOrCreateRun(
  runs: Map<string, RunTraceState>,
  runId: string,
  event: EventEnvelope,
  ts: bigint,
): RunTraceState {
  const existing = runs.get(runId);
  if (existing) {
    existing.root.endNs = maxBigInt(existing.root.endNs, ts);
    return existing;
  }
  const traceId = traceIdForRun(runId);
  const root = createMutableSpan({
    traceId,
    spanId: spanIdForEvent(event.id, "run"),
    name: "run",
    startNs: ts,
    attributes: { "factory.run.id": runId },
  });
  const state: RunTraceState = {
    runId,
    traceId,
    root,
    spans: [root],
    stages: new Map(),
    stageMetaBySlot: new Map(),
    pendingRetries: new Map(),
    gatePasses: new Map(),
    latestGateSpan: new Map(),
    effects: new Map(),
    approvals: new Map(),
    totalCostUsd: 0,
    hasCost: false,
    totalInputTokens: 0,
    hasInputTokens: false,
    totalOutputTokens: 0,
    hasOutputTokens: false,
  };
  runs.set(runId, state);
  return state;
}

function applyStageMeta(attrs: Record<string, AttributeValue>, meta: StageMeta | undefined): void {
  if (!meta) return;
  setAttr(attrs, "factory.stage.kind", meta.kind);
  setAttr(attrs, "factory.stage.harness", meta.harness);
  setAttr(attrs, "factory.stage.model", meta.model);
  setAttr(attrs, "gen_ai.request.model", meta.model);
  setAttr(attrs, "factory.stage.profile", meta.profile);
  setAttr(attrs, "factory.stage.pool", meta.pool);
  setAttr(attrs, "factory.stage.runner", meta.runner);
  setAttr(attrs, "factory.stage.isolation", meta.isolation);
}

/**
 * Ensures a stage attempt span exists if a retry was scheduled without an explicit `stage.started`
 * event (as in `examples/events/run-lifecycle.yaml`, where attempt 2 goes straight from
 * `stage.retry_scheduled` to `stage.submitted`).
 */
function materializePendingRetryStage(
  run: RunTraceState,
  stage: StageInstance,
  ts: bigint,
): MutableSpan | undefined {
  const key = stageKey(stage);
  const existing = run.stages.get(key);
  if (existing) {
    existing.endNs = maxBigInt(existing.endNs, ts);
    return existing;
  }
  const retry = run.pendingRetries.get(key);
  if (!retry) return undefined;
  run.pendingRetries.delete(key);

  const span = createMutableSpan({
    traceId: run.traceId,
    spanId: spanIdForEvent(retry.eventId, "stage"),
    parentSpanId: run.root.spanId,
    name: `stage.${stage.id}`,
    startNs: retry.startNs,
    endNs: ts,
    attributes: { "factory.run.id": run.runId },
  });
  setStageAttrs(span.attributes, stage);
  applyStageMeta(span.attributes, retry.inherited ?? run.stageMetaBySlot.get(stageSlot(stage)));
  setAttr(span.attributes, "factory.stage.retry_cause", retry.cause);
  setAttr(span.attributes, "factory.stage.retry_gate", retry.gate);
  setAttr(span.attributes, "factory.stage.retries_used", retry.retriesUsed);
  run.stages.set(key, span);
  run.spans.push(span);
  return span;
}

function roundUsd(value: number): number {
  const scaled = value * 1e6;
  return Number.isFinite(scaled) ? Math.round(scaled) / 1e6 : value;
}

function finalizeSpan(span: MutableSpan): TelemetrySpan {
  return {
    traceId: span.traceId,
    spanId: span.spanId,
    ...(span.parentSpanId === undefined ? {} : { parentSpanId: span.parentSpanId }),
    name: span.name,
    kind: span.kind,
    startTimeUnixNano: span.startNs.toString(),
    endTimeUnixNano: maxBigInt(span.startNs, span.endNs).toString(),
    attributes: { ...span.attributes },
    status: {
      code: span.statusCode,
      ...(span.statusMessage === undefined ? {} : { message: span.statusMessage }),
    },
    ...(span.events.length === 0 ? {} : { events: [...span.events] }),
  };
}

/**
 * Derives OpenTelemetry spans from an array of catalog events.
 *
 * Pure and deterministic: the same log yields the same traces, span trees, and ids regardless of
 * stream interleaving.
 */
export function spansFromEvents(events: readonly EventEnvelope[]): TelemetrySpan[] {
  const ordered = [...events].sort(compareEvents);
  const runs = new Map<string, RunTraceState>();

  for (const envelope of ordered) {
    if (envelope.typeVersion !== 1) continue;
    const runId = runIdOf(envelope);
    if (!runId) continue;

    const ts = isoToUnixNano(envelope.occurredAt);
    const run = getOrCreateRun(runs, runId, envelope, ts);
    const event = envelope as FactoryEvent;

    switch (event.type) {
      case "run.created": {
        const p = event.payload;
        run.root.name = `run.${p.template.name}`;
        setAttr(run.root.attributes, "factory.work_item.id", p.workItemId);
        setAttr(run.root.attributes, "factory.workflow.name", p.template.name);
        setAttr(run.root.attributes, "factory.workflow.version", p.template.version);
        setAttr(run.root.attributes, "factory.workflow.digest", p.template.digest);
        setAttr(
          run.root.attributes,
          "factory.run.initiator",
          `${p.initiator.kind}:${p.initiator.id}`,
        );
        setAttr(run.root.attributes, "factory.run.parent_id", p.parentRunId);
        setAttr(run.root.attributes, "factory.run.retry_of", p.retryOf);
        break;
      }

      case "run.risk_classified": {
        setAttr(run.root.attributes, "factory.run.risk_tier", event.payload.tier);
        break;
      }

      case "run.status_changed": {
        const p = event.payload;
        setAttr(run.root.attributes, "factory.run.status", p.to);
        setAttr(run.root.attributes, "factory.run.reason", p.reason);
        if (FINAL_OK_STATUSES.has(p.to)) {
          run.root.statusCode = "ok";
          delete run.root.statusMessage;
          run.root.closed = true;
        } else if (ERROR_STATUSES.has(p.to)) {
          run.root.statusCode = "error";
          run.root.statusMessage = p.detail ?? p.reason ?? p.to;
        } else {
          run.root.statusCode = "unset";
          delete run.root.statusMessage;
        }
        break;
      }

      case "change.resolved": {
        const p = event.payload;
        setAttr(run.root.attributes, "factory.change.resolution", p.resolution);
        if (!run.root.closed) {
          if (p.resolution === "merged") {
            run.root.statusCode = "ok";
            delete run.root.statusMessage;
          } else {
            run.root.statusCode = "error";
            run.root.statusMessage = "change_closed";
          }
          run.root.closed = true;
        }
        break;
      }

      case "change.reverted": {
        setAttr(run.root.attributes, "factory.change.reverted", true);
        run.root.statusCode = "error";
        run.root.statusMessage = event.payload.reason ?? "change_reverted";
        break;
      }

      case "stage.skipped": {
        const p = event.payload;
        const attrs: Record<string, AttributeValue> = {
          "factory.stage.id": p.stage.id,
          "factory.stage.reason": p.reason,
        };
        setAttr(attrs, "factory.stage.kind", p.kind);
        run.root.events.push({
          name: "stage.skipped",
          timeUnixNano: ts.toString(),
          attributes: attrs,
        });
        break;
      }

      case "stage.started": {
        const p = event.payload;
        const key = stageKey(p.stage);
        const retry = run.pendingRetries.get(key);
        if (retry) run.pendingRetries.delete(key);

        const meta: StageMeta = {
          kind: p.kind,
          ...(p.harness === undefined ? {} : { harness: p.harness }),
          ...(p.model === undefined ? {} : { model: p.model }),
          ...(p.profile === undefined ? {} : { profile: p.profile }),
          ...(p.pool === undefined ? {} : { pool: p.pool }),
          ...(p.runner === undefined ? {} : { runner: p.runner }),
          ...(p.isolation === undefined ? {} : { isolation: p.isolation }),
        };
        run.stageMetaBySlot.set(stageSlot(p.stage), meta);

        const span = createMutableSpan({
          traceId: run.traceId,
          spanId: spanIdForEvent(event.id, "stage"),
          parentSpanId: run.root.spanId,
          name: `stage.${p.stage.id}`,
          startNs: ts,
          attributes: { "factory.run.id": run.runId },
        });
        setStageAttrs(span.attributes, p.stage);
        applyStageMeta(span.attributes, meta);
        setAttr(span.attributes, "factory.stage.initial_context_tokens", p.initialContextTokens);
        if (retry) {
          setAttr(span.attributes, "factory.stage.retry_cause", retry.cause);
          setAttr(span.attributes, "factory.stage.retry_gate", retry.gate);
          setAttr(span.attributes, "factory.stage.retries_used", retry.retriesUsed);
        }
        run.stages.set(key, span);
        run.spans.push(span);
        break;
      }

      case "stage.submitted": {
        const p = event.payload;
        const stageSpan = materializePendingRetryStage(run, p.stage, ts);
        if (stageSpan) {
          stageSpan.endNs = maxBigInt(stageSpan.endNs, ts);
          stageSpan.events.push({
            name: "stage.submitted",
            timeUnixNano: ts.toString(),
            attributes: {
              "factory.artifact.count": p.artifacts.length,
            },
          });
        }
        break;
      }

      case "stage.retry_scheduled": {
        const p = event.payload;
        // Close the previous attempt if it did not emit its own stage.completed.
        if (p.stage.attempt > 1) {
          const prev = run.stages.get(prevAttemptKey(p.stage));
          if (prev && !prev.closed) {
            prev.endNs = maxBigInt(prev.endNs, ts);
            prev.closed = true;
            if (p.cause === "gate_failed" || p.cause === "error") {
              prev.statusCode = "error";
              prev.statusMessage = p.gate ? `${p.cause}: ${p.gate}` : p.cause;
            }
          }
        }
        const inherited = run.stageMetaBySlot.get(stageSlot(p.stage));
        run.pendingRetries.set(stageKey(p.stage), {
          eventId: event.id,
          startNs: ts,
          cause: p.cause,
          ...(p.gate === undefined ? {} : { gate: p.gate }),
          retriesUsed: p.retriesUsed,
          retriesMax: p.retriesMax,
          ...(inherited === undefined ? {} : { inherited }),
        });
        break;
      }

      case "stage.completed": {
        const p = event.payload;
        const key = stageKey(p.stage);
        let span = run.stages.get(key) ?? materializePendingRetryStage(run, p.stage, ts);
        if (!span) {
          span = createMutableSpan({
            traceId: run.traceId,
            spanId: spanIdForEvent(event.id, "stage"),
            parentSpanId: run.root.spanId,
            name: `stage.${p.stage.id}`,
            startNs: ts,
            attributes: { "factory.run.id": run.runId },
          });
          setStageAttrs(span.attributes, p.stage);
          applyStageMeta(span.attributes, run.stageMetaBySlot.get(stageSlot(p.stage)));
          run.stages.set(key, span);
          run.spans.push(span);
        }
        span.endNs = maxBigInt(span.endNs, ts);
        span.closed = true;
        setAttr(span.attributes, "factory.stage.outcome", p.outcome);
        if (p.usage) {
          setAttr(span.attributes, "factory.stage.cost_usd", p.usage.costUsd);
          setAttr(span.attributes, "gen_ai.usage.input_tokens", p.usage.inputTokens);
          setAttr(span.attributes, "gen_ai.usage.output_tokens", p.usage.outputTokens);
          setAttr(span.attributes, "factory.stage.active_ms", p.usage.activeMs);
          if (Number.isFinite(p.usage.costUsd) && p.usage.costUsd >= 0) {
            run.totalCostUsd += p.usage.costUsd;
            run.hasCost = true;
          }
          if (
            p.usage.inputTokens !== undefined &&
            Number.isFinite(p.usage.inputTokens) &&
            p.usage.inputTokens >= 0
          ) {
            run.totalInputTokens += p.usage.inputTokens;
            run.hasInputTokens = true;
          }
          if (
            p.usage.outputTokens !== undefined &&
            Number.isFinite(p.usage.outputTokens) &&
            p.usage.outputTokens >= 0
          ) {
            run.totalOutputTokens += p.usage.outputTokens;
            run.hasOutputTokens = true;
          }
        }
        if (p.outcome === "succeeded") {
          span.statusCode = "ok";
          delete span.statusMessage;
        } else {
          span.statusCode = "error";
          span.statusMessage = p.error?.message ?? p.outcome;
          setAttr(span.attributes, "factory.error.code", p.error?.code);
        }
        break;
      }

      case "gate.pass_started": {
        const p = event.payload;
        const stageSpan =
          run.stages.get(stageKey(p.stage)) ?? materializePendingRetryStage(run, p.stage, ts);
        const parentSpanId = stageSpan?.spanId ?? run.root.spanId;
        const span = createMutableSpan({
          traceId: run.traceId,
          spanId: spanIdForEvent(event.id, "gate_pass"),
          parentSpanId,
          name: "gate.pass",
          startNs: ts,
          attributes: {
            "factory.run.id": run.runId,
            "factory.gate.pass_id": p.passId,
            "factory.gate.trigger": p.trigger,
            "factory.artifact.hash": p.artifactHash,
            "factory.gate.count": p.gates.length,
          },
        });
        setStageAttrs(span.attributes, p.stage);
        run.gatePasses.set(p.passId, span);
        run.spans.push(span);
        break;
      }

      case "gate.result_recorded": {
        const p = event.payload;
        const passSpan = run.gatePasses.get(p.passId);
        const stageSpan = run.stages.get(stageKey(p.stage));
        const parentSpanId = passSpan?.spanId ?? stageSpan?.spanId ?? run.root.spanId;
        if (passSpan) passSpan.endNs = maxBigInt(passSpan.endNs, ts);
        if (stageSpan && !stageSpan.closed) stageSpan.endNs = maxBigInt(stageSpan.endNs, ts);

        const durationNs =
          p.durationMs !== undefined && Number.isFinite(p.durationMs) && p.durationMs >= 0
            ? BigInt(Math.round(p.durationMs)) * 1_000_000n
            : 0n;
        const startNs = ts >= durationNs ? ts - durationNs : 0n;

        const span = createMutableSpan({
          traceId: run.traceId,
          spanId: spanIdForEvent(event.id, "gate"),
          parentSpanId,
          name: `gate.${p.gate}`,
          startNs,
          endNs: ts,
          attributes: {
            "factory.run.id": run.runId,
            "factory.gate.pass_id": p.passId,
            "factory.gate.name": p.gate,
            "factory.gate.kind": p.kind,
            "factory.gate.enforcement": p.enforcement,
            "factory.gate.result": p.result,
            "factory.gate.cached": p.cached,
            "factory.artifact.hash": p.artifactHash,
          },
        });
        setStageAttrs(span.attributes, p.stage);
        setAttr(span.attributes, "factory.gate.execution", p.execution);
        setAttr(span.attributes, "factory.gate.duration_ms", p.durationMs);
        setAttr(span.attributes, "factory.gate.summary", p.summary);
        setAttr(span.attributes, "factory.gate.fingerprint", p.fingerprint);
        setAttr(span.attributes, "factory.gate.flaky", p.flaky);
        if (p.judge) {
          setAttr(span.attributes, "factory.gate.judge_model", p.judge.model);
          setAttr(span.attributes, "gen_ai.request.model", p.judge.model);
          setAttr(span.attributes, "factory.gate.judge_confidence", p.judge.confidence);
        }
        if (p.result === "pass") {
          span.statusCode = "ok";
        } else if (p.result === "fail" || p.result === "error") {
          span.statusCode = "error";
          span.statusMessage = p.summary ?? p.result;
        }
        span.closed = true;
        run.latestGateSpan.set(gateLookupKey(p.stage, p.gate, p.artifactHash), span);
        run.spans.push(span);
        break;
      }

      case "gate.waived": {
        const p = event.payload;
        const gateSpan = run.latestGateSpan.get(gateLookupKey(p.stage, p.gate, p.artifactHash));
        if (gateSpan) {
          setAttr(gateSpan.attributes, "factory.gate.waived", true);
          gateSpan.events.push({
            name: "gate.waived",
            timeUnixNano: ts.toString(),
            attributes: { "factory.gate.waive_reason": p.reason },
          });
        }
        break;
      }

      case "gate.inconclusive_resolved": {
        const p = event.payload;
        const gateSpan = run.latestGateSpan.get(gateLookupKey(p.stage, p.gate, p.artifactHash));
        if (gateSpan) {
          setAttr(gateSpan.attributes, "factory.gate.resolution", p.resolution);
          gateSpan.statusCode = p.resolution === "pass" ? "ok" : "error";
          if (p.resolution === "fail") {
            gateSpan.statusMessage = p.reason;
          } else {
            delete gateSpan.statusMessage;
          }
          gateSpan.events.push({
            name: "gate.inconclusive_resolved",
            timeUnixNano: ts.toString(),
            attributes: {
              "factory.gate.resolution": p.resolution,
              "factory.gate.resolution_reason": p.reason,
            },
          });
        }
        break;
      }

      case "gate.pass_completed": {
        const p = event.payload;
        const span = run.gatePasses.get(p.passId);
        if (span) {
          span.endNs = maxBigInt(span.endNs, ts);
          span.closed = true;
          setAttr(span.attributes, "factory.gate.pass_outcome", p.outcome);
          setAttr(span.attributes, "factory.gate.stopped_at", p.stoppedAt);
          if (p.outcome === "satisfied") {
            span.statusCode = "ok";
            delete span.statusMessage;
          } else if (p.outcome === "failed" || p.outcome === "error") {
            span.statusCode = "error";
            span.statusMessage = p.stoppedAt ? `${p.outcome} at ${p.stoppedAt}` : p.outcome;
          }
        }
        const stageSpan = run.stages.get(stageKey(p.stage));
        if (stageSpan && !stageSpan.closed) {
          stageSpan.endNs = maxBigInt(stageSpan.endNs, ts);
        }
        break;
      }

      case "effect.requested": {
        const p = event.payload;
        const stageSpan =
          run.stages.get(stageKey(p.stage)) ?? materializePendingRetryStage(run, p.stage, ts);
        const parentSpanId = stageSpan?.spanId ?? run.root.spanId;
        const span = createMutableSpan({
          traceId: run.traceId,
          spanId: spanIdForEvent(event.id, "effect"),
          parentSpanId,
          name: `effect.${p.effect}`,
          kind: "client",
          startNs: ts,
          attributes: {
            "factory.run.id": run.runId,
            "factory.effect.name": p.effect,
            "factory.effect.kind": p.kind,
            "factory.effect.idempotency_key": p.idempotencyKey,
          },
        });
        setStageAttrs(span.attributes, p.stage);
        setAttr(span.attributes, "factory.approval.id", p.approvalId);
        setAttr(span.attributes, "factory.artifact.hash", p.artifactHash);
        run.effects.set(p.idempotencyKey, span);
        run.spans.push(span);
        break;
      }

      case "effect.started": {
        const p = event.payload;
        let span = run.effects.get(p.idempotencyKey);
        if (!span) {
          span = createMutableSpan({
            traceId: run.traceId,
            spanId: spanIdForEvent(event.id, "effect"),
            parentSpanId: run.root.spanId,
            name: `effect.${p.effect}`,
            kind: "client",
            startNs: ts,
            attributes: {
              "factory.run.id": run.runId,
              "factory.effect.name": p.effect,
              "factory.effect.kind": p.kind,
              "factory.effect.idempotency_key": p.idempotencyKey,
            },
          });
          run.effects.set(p.idempotencyKey, span);
          run.spans.push(span);
        } else {
          span.endNs = maxBigInt(span.endNs, ts);
          span.events.push({ name: "effect.started", timeUnixNano: ts.toString() });
        }
        break;
      }

      case "effect.succeeded": {
        const p = event.payload;
        let span = run.effects.get(p.idempotencyKey);
        if (!span) {
          span = createMutableSpan({
            traceId: run.traceId,
            spanId: spanIdForEvent(event.id, "effect"),
            parentSpanId: run.root.spanId,
            name: `effect.${p.effect}`,
            kind: "client",
            startNs: ts,
            attributes: {
              "factory.run.id": run.runId,
              "factory.effect.name": p.effect,
              "factory.effect.kind": p.kind,
              "factory.effect.idempotency_key": p.idempotencyKey,
            },
          });
          run.effects.set(p.idempotencyKey, span);
          run.spans.push(span);
        }
        span.endNs = maxBigInt(span.endNs, ts);
        span.closed = true;
        span.statusCode = "ok";
        delete span.statusMessage;
        setAttr(span.attributes, "factory.effect.outcome", "succeeded");
        setAttr(span.attributes, "factory.effect.external_url", p.externalUrl);
        break;
      }

      case "effect.failed": {
        const p = event.payload;
        let span = run.effects.get(p.idempotencyKey);
        if (!span) {
          span = createMutableSpan({
            traceId: run.traceId,
            spanId: spanIdForEvent(event.id, "effect"),
            parentSpanId: run.root.spanId,
            name: `effect.${p.effect}`,
            kind: "client",
            startNs: ts,
            attributes: {
              "factory.run.id": run.runId,
              "factory.effect.name": p.effect,
              "factory.effect.kind": p.kind,
              "factory.effect.idempotency_key": p.idempotencyKey,
            },
          });
          run.effects.set(p.idempotencyKey, span);
          run.spans.push(span);
        }
        span.endNs = maxBigInt(span.endNs, ts);
        span.closed = true;
        span.statusCode = "error";
        span.statusMessage = p.error.message;
        setAttr(span.attributes, "factory.effect.outcome", "failed");
        setAttr(span.attributes, "factory.effect.retryable", p.retryable);
        setAttr(span.attributes, "factory.error.code", p.error.code);
        break;
      }

      case "approval.requested": {
        const p = event.payload;
        const stageSpan =
          run.stages.get(stageKey(p.stage)) ?? materializePendingRetryStage(run, p.stage, ts);
        const parentSpanId = stageSpan?.spanId ?? run.root.spanId;
        const span = createMutableSpan({
          traceId: run.traceId,
          spanId: spanIdForEvent(event.id, "approval"),
          parentSpanId,
          name: "approval.wait",
          startNs: ts,
          attributes: {
            "factory.run.id": run.runId,
            "factory.approval.id": p.approvalId,
            "factory.approval.policy": p.policy,
          },
        });
        setStageAttrs(span.attributes, p.stage);
        setAttr(span.attributes, "factory.approval.autonomy_mode", p.autonomyMode);
        run.approvals.set(p.approvalId, span);
        run.spans.push(span);
        break;
      }

      case "approval.decided": {
        const p = event.payload;
        const span = run.approvals.get(p.approvalId);
        if (span) {
          span.endNs = maxBigInt(span.endNs, ts);
          setAttr(span.attributes, "factory.approval.decision", p.decision);
          setAttr(span.attributes, "factory.approval.channel", p.channel);
          span.events.push({
            name: "approval.decided",
            timeUnixNano: ts.toString(),
            attributes: {
              "factory.approval.decision": p.decision,
              "factory.approval.channel": p.channel,
            },
          });
          if (p.decision === "reject") {
            span.closed = true;
            span.statusCode = "error";
            span.statusMessage = p.comment ?? "rejected";
            setAttr(span.attributes, "factory.approval.outcome", "rejected");
          } else if (p.decision === "request_changes") {
            span.closed = true;
            setAttr(span.attributes, "factory.approval.outcome", "changes_requested");
          }
        }
        break;
      }

      case "approval.auto_approved": {
        const p = event.payload;
        let span = run.approvals.get(p.approvalId);
        if (!span) {
          const stageSpan = run.stages.get(stageKey(p.stage));
          span = createMutableSpan({
            traceId: run.traceId,
            spanId: spanIdForEvent(event.id, "approval"),
            parentSpanId: stageSpan?.spanId ?? run.root.spanId,
            name: "approval.wait",
            startNs: ts,
            attributes: {
              "factory.run.id": run.runId,
              "factory.approval.id": p.approvalId,
              "factory.approval.policy": p.policy,
            },
          });
          setStageAttrs(span.attributes, p.stage);
          run.approvals.set(p.approvalId, span);
          run.spans.push(span);
        }
        span.endNs = maxBigInt(span.endNs, ts);
        span.closed = true;
        span.statusCode = "ok";
        delete span.statusMessage;
        setAttr(span.attributes, "factory.approval.auto_approved", true);
        setAttr(span.attributes, "factory.approval.outcome", "auto_approved");
        break;
      }

      case "approval.satisfied": {
        const p = event.payload;
        const span = run.approvals.get(p.approvalId);
        if (span) {
          span.endNs = maxBigInt(span.endNs, ts);
          span.closed = true;
          span.statusCode = "ok";
          delete span.statusMessage;
          setAttr(span.attributes, "factory.approval.outcome", "satisfied");
        }
        break;
      }

      case "approval.expired": {
        const p = event.payload;
        const span = run.approvals.get(p.approvalId);
        if (span) {
          span.endNs = maxBigInt(span.endNs, ts);
          span.closed = true;
          span.statusCode = "error";
          span.statusMessage = p.outcome;
          setAttr(span.attributes, "factory.approval.outcome", p.outcome);
        }
        break;
      }

      case "approval.invalidated": {
        const p = event.payload;
        const span = run.approvals.get(p.approvalId);
        if (span) {
          span.endNs = maxBigInt(span.endNs, ts);
          span.closed = true;
          span.statusCode = "error";
          span.statusMessage = p.cause;
          setAttr(span.attributes, "factory.approval.outcome", "invalidated");
          setAttr(span.attributes, "factory.approval.invalidated_cause", p.cause);
        }
        break;
      }

      case "approval.reminder_sent":
      case "approval.escalated":
      case "approval.carried_over": {
        const p = event.payload;
        const span = run.approvals.get(p.approvalId);
        if (span) {
          span.endNs = maxBigInt(span.endNs, ts);
          span.events.push({ name: event.type, timeUnixNano: ts.toString() });
        }
        break;
      }

      default:
        break;
    }
  }

  const out: TelemetrySpan[] = [];
  const sortedRuns = [...runs.values()].sort((a, b) => {
    if (a.root.startNs !== b.root.startNs) return a.root.startNs < b.root.startNs ? -1 : 1;
    return a.traceId < b.traceId ? -1 : a.traceId > b.traceId ? 1 : 0;
  });

  for (const run of sortedRuns) {
    if (run.hasCost) {
      setAttr(run.root.attributes, "factory.run.cost_usd", roundUsd(run.totalCostUsd));
    }
    if (run.hasInputTokens) {
      setAttr(run.root.attributes, "gen_ai.usage.input_tokens", run.totalInputTokens);
    }
    if (run.hasOutputTokens) {
      setAttr(run.root.attributes, "gen_ai.usage.output_tokens", run.totalOutputTokens);
    }

    const [root, ...children] = run.spans;
    if (!root) continue;
    children.sort((a, b) => {
      if (a.startNs !== b.startNs) return a.startNs < b.startNs ? -1 : 1;
      return a.spanId < b.spanId ? -1 : a.spanId > b.spanId ? 1 : 0;
    });
    out.push(finalizeSpan(root));
    for (const child of children) {
      out.push(finalizeSpan(child));
    }
  }

  return out;
}
