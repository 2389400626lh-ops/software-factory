import type { NodeId } from "@agentrail/contracts";
import type { Fence, Json } from "@agentrail/core";
import type { HarnessEvent } from "@agentrail/harness";
import { canonical, sha256Hex } from "../canonical.ts";
import type { GuidanceDelivery, LiveGuidance, Result, WorkerRefusal } from "../contract.ts";
import { type GuidanceOutcome, LIVE_GUIDANCE_PENDING } from "../decide.ts";
import type { AccessRecord } from "../dispatch-records.ts";
import { SYSTEM } from "../domain.ts";
import { runStream, type WorkflowEngine } from "../engine.ts";
import { pendingGuidance, type RunView } from "../state.ts";
import type { DispatchContext } from "./context.ts";
import { current, live, own, recordOutcome } from "./lease.ts";
import { notTheRuns, ok, refuse, stale, unrecordedUnder } from "./refusals.ts";

/** The most harness events or guidance outcomes one call carries (the worker's batch size). */
const SESSION_BATCH = 64;

const GUIDANCE_OUTCOMES: ReadonlySet<string> = new Set([
  "interrupted",
  "next_turn",
  "injected",
  "unsupported",
] satisfies GuidanceOutcome[]);

/**
 * Tells the ring a lease's stream is open, when its assignment is handed out (`sessions.open`).
 * The lease's record is read last, with nothing awaited between it and the call, as an append
 * does: a lease closed meanwhile (a cancel while it was handed over) is never opened after its
 * stream ended. A ring that throws fails no grant.
 */
export async function openSession(context: DispatchContext, rec: AccessRecord) {
  const { options, records, onError } = context;
  const ring = options.sessions;
  if (!ring?.open) return;
  try {
    const now = await records.get(rec.leaseId);
    if (!now || now.closed || now.handingBack) return;
    ring.open({ runId: rec.runId, leaseId: rec.leaseId });
  } catch (error) {
    onError(error);
  }
}

/**
 * The live guidance waiting under a lease, as its renewal carries it: what the run's row holds
 * (`session.guidance_sent` not yet reported delivered), oldest first, each with its sender's
 * name from the directory when it has one.
 */
export async function guidanceFor(
  context: DispatchContext,
  v: RunView | null,
  rec: AccessRecord,
): Promise<LiveGuidance[]> {
  const { engine, onError } = context;
  const waiting = pendingGuidance(v, rec.leaseId).slice(0, LIVE_GUIDANCE_PENDING);
  if (waiting.length === 0) return [];
  let names: Awaited<ReturnType<WorkflowEngine["runAndDirectory"]>>["directory"];
  try {
    names = (await engine.runAndDirectory(rec.runId)).directory;
  } catch (error) {
    onError(error);
  }
  return waiting.map((g) => {
    const name = g.from.kind === "user" ? names?.user(g.from.id)?.displayName : undefined;
    return {
      id: g.guidanceId,
      message: g.message,
      from: g.from,
      ...(name ? { fromName: name } : {}),
      mode: g.mode,
      at: g.at,
    };
  });
}

/** The shape of a harness event, as far as keeping it needs (`WORKER_ROUTES.sessionEvents`). */
const harnessEvent = (e: unknown): e is HarnessEvent => {
  const x = e as { type?: unknown; seq?: unknown; turn?: unknown } | null;
  return (
    typeof x === "object" &&
    x !== null &&
    typeof x.type === "string" &&
    Number.isSafeInteger(x.seq) &&
    Number.isSafeInteger(x.turn)
  );
};

/** A guidance report as recorded: each id once, with its outcome. Undefined: it doesn't validate. */
function deliveries(given: unknown): GuidanceDelivery[] | undefined {
  if (!Array.isArray(given) || given.length > SESSION_BATCH) return undefined;
  const out = new Map<string, GuidanceDelivery>();
  for (const item of given as unknown[]) {
    const d = item as { id?: unknown; outcome?: unknown } | null;
    if (
      typeof d !== "object" ||
      d === null ||
      typeof d.id !== "string" ||
      d.id === "" ||
      d.id.length > 128 ||
      typeof d.outcome !== "string" ||
      !GUIDANCE_OUTCOMES.has(d.outcome)
    )
      return undefined;
    if (!out.has(d.id)) out.set(d.id, { id: d.id, outcome: d.outcome as GuidanceOutcome });
  }
  return [...out.values()];
}

/**
 * An attempt's harness events, for people watching it (ADR-0020 §5): appended to the ring
 * only under a live lease the caller holds that is still the run's. The lease's record is
 * read last, with nothing awaited between it and the append: a close marks the record before
 * it ends the lease's stream, so no batch lands after its stream ended.
 */
export async function sessionEvents(
  context: DispatchContext,
  worker: NodeId,
  fence: Fence,
  events: HarnessEvent[],
): Promise<Result<{ accepted: number }, WorkerRefusal>> {
  const { options, engine, records } = context;
  const owned = await own(context, worker, fence);
  if (!owned.ok) return owned;
  const rec = owned.value;
  if (!rec || rec.closed || rec.handingBack) return stale(context, rec, "The lease has ended.");
  if (!Array.isArray(events) || events.length > SESSION_BATCH || !events.every(harnessEvent))
    return refuse(
      "invalid_report",
      `A batch is at most ${SESSION_BATCH} harness events, each with its type, seq and turn.`,
    );
  if (!(await live(context, fence)).live) return stale(context, rec, "The lease has ended.");
  if (!current(await engine.view(rec.runId), rec)) return notTheRuns();
  const ring = options.sessions;
  const now = await records.get(rec.leaseId);
  if (!now || now.closed || now.handingBack)
    return stale(context, now ?? rec, "The lease has ended.");
  if (!ring) return ok({ accepted: 0 });
  const { runId, stage, leaseId } = rec;
  return ok({ accepted: ring.append({ runId, stage, leaseId }, events) });
}

/**
 * What the executor did with the guidance this lease's renewals carried (ADR-0020 §5):
 * `session.guidance_delivered`, once per guidance still waiting under the lease. Core admits
 * it under the lease's row in the transaction that records it, receipt first: an identical
 * retry gets its first answer even after the lease ended, and anything new under a lease
 * that ended, or that the run's attempt no longer names, records nothing (`stale_fence`).
 */
export async function guidanceDelivered(
  context: DispatchContext,
  worker: NodeId,
  fence: Fence,
  delivered: GuidanceDelivery[],
): Promise<Result<{ recorded: number }, WorkerRefusal>> {
  const owned = await own(context, worker, fence);
  if (!owned.ok) return owned;
  const rec = owned.value;
  if (!rec)
    return refuse("stale_fence", "This coordinator granted no such lease.", {
      reason: "expired",
    });
  const list = deliveries(delivered);
  if (!list)
    return refuse(
      "invalid_report",
      `A guidance report names at most ${SESSION_BATCH} guidance ids, each with what became of it.`,
    );
  if (list.length === 0) return ok({ recorded: 0 });
  const handled = await recordOutcome(
    context,
    {
      key: `guidance:${rec.leaseId}:${sha256Hex(canonical(list))}`,
      stream: runStream(rec.runId),
      actor: SYSTEM.scheduler,
      body: {
        type: "guidance_delivered",
        stage: rec.stage,
        leaseId: rec.leaseId,
        delivered: list,
      } as unknown as Json,
    },
    fence,
  );
  if (!handled.ok) return unrecordedUnder(context, rec, handled.error, "the guidance report");
  return ok({ recorded: handled.ids.length });
}
