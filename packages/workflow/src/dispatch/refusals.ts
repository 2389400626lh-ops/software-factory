import type { WorkerRefusal } from "../contract.ts";
import type { AccessRecord } from "../dispatch-records.ts";
import { agentAttempt, TERMINAL } from "../state.ts";
import type { DispatchContext } from "./context.ts";

export type Refused = { ok: false; error: WorkerRefusal };

export const refuse = (
  code: WorkerRefusal["code"],
  message: string,
  extra: Partial<WorkerRefusal> = {},
): Refused => ({ ok: false, error: { code, message, ...extra } });

export const ok = <T>(value: T) => ({ ok: true as const, value });

/**
 * Refuses when this node may not write the log (a replica, a store copied to another machine):
 * checked before a call touches anything, so such a node never closes a lease's access, marks
 * its record closed, or answers that a lease was handed back while its durable lease stays live.
 */
export async function writer(
  context: DispatchContext,
  message: string,
): Promise<Refused | undefined> {
  const { core } = context;
  const authority = await core.authority();
  if (authority.state === "coordinator") return undefined;
  return refuse("not_coordinator", message, {
    ...(authority.following ? { coordinator: authority.following.coordinator } : {}),
  });
}

/** A command the log didn't take, as the worker's refusal: passed on, never answered as done. */
export function unrecorded(context: DispatchContext, error: string, what: string): Refused {
  const { heartbeatMs } = context;
  if (error === "not-authority")
    return refuse("not_coordinator", `This node may not write the log, so ${what}.`);
  return refuse("unavailable", `The log can't take it now (${error}), so ${what}.`, {
    retryAfterMs: heartbeatMs,
  });
}

/** Why a lease isn't current any more, for `stale_fence`. */
async function staleReason(
  context: DispatchContext,
  record: AccessRecord,
): Promise<NonNullable<WorkerRefusal["reason"]>> {
  const { engine, records } = context;
  if (record.closed?.why === "released" || record.closed?.why === "failed") return "released";
  if (record.handingBack && !record.closed) return "released";
  if (record.closed?.why === "canceled") return "canceled";
  const leases = await records.attempt(record.runId, record.stage);
  if (leases.indexOf(record.leaseId) < leases.length - 1) return "reclaimed";
  const v = await engine.view(record.runId);
  if (!v || TERMINAL.has(v.status) || !agentAttempt(v, record.stage)) return "canceled";
  return "expired";
}

export async function stale(
  context: DispatchContext,
  record: AccessRecord | undefined,
  message: string,
): Promise<Refused> {
  if (!record) return refuse("stale_fence", message, { reason: "expired" });
  return refuse("stale_fence", message, { reason: await staleReason(context, record) });
}

export const notCoordinator = () => refuse("not_coordinator", "This node no longer grants leases.");

export const tooSlow = (context: DispatchContext) =>
  refuse("unavailable", `The assignment couldn't be handed over within ${context.handoverMs} ms.`, {
    retryAfterMs: context.heartbeatMs,
  });

export const ranOut = () =>
  refuse("stale_fence", "The lease ran out before its assignment was handed out.", {
    reason: "expired",
  });

export const notTheRuns = () =>
  refuse("stale_fence", "The attempt is no longer the run's.", { reason: "canceled" });

/**
 * What a worker sent under its lease beside its outcome, and the log didn't take: a lease that
 * ended, or that the run's attempt no longer names, is `stale_fence`; anything else is passed
 * on, never answered as done.
 */
export async function unrecordedUnder(
  context: DispatchContext,
  rec: AccessRecord,
  error: string,
  what: string,
): Promise<Refused> {
  const { records } = context;
  if (error === "stale-fence")
    return stale(context, (await records.get(rec.leaseId)) ?? rec, "The lease has ended.");
  if (error === "key-conflict")
    return refuse("invalid_report", `Something else was recorded for ${what}.`);
  return unrecorded(context, error, `${what} isn't recorded`);
}
