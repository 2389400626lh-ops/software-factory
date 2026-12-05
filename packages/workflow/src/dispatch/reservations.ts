import type { StageInstance } from "@agentrail/contracts";
import type { Json } from "@agentrail/core";
import type { LeaseId } from "../contract.ts";
import type { AccessRecord } from "../dispatch-records.ts";
import { SYSTEM } from "../domain.ts";
import { runStream } from "../engine.ts";
import { conflictBlock, type HeldReservation, pathsToReserve } from "../reservations.ts";
import type { RunView } from "../state.ts";
import type { DispatchContext } from "./context.ts";
import { live } from "./lease.ts";
import { type Refused, refuse } from "./refusals.ts";

/**
 * One call to the context domain's reservations, given up after one heartbeat: a claim, a
 * renewal and a close never wait longer on it. Undefined: it didn't answer in time, or threw.
 */
async function askPaths<T>(
  context: DispatchContext,
  work: (signal: AbortSignal) => Promise<T>,
): Promise<T | undefined> {
  const { heartbeatMs, timers, onError } = context;
  const controller = new AbortController();
  let timer: unknown;
  const late = new Promise<undefined>((resolve) => {
    timer = timers.set(() => {
      controller.abort();
      resolve(undefined);
    }, heartbeatMs);
  });
  try {
    return await Promise.race([work(controller.signal), late]);
  } catch (error) {
    onError(error);
    return undefined;
  } finally {
    timers.clear(timer);
  }
}

/**
 * Takes the paths an attempt declares, for the lease about to be recorded (reservations.ts):
 * `held` is undefined for an attempt that declares none, and without a port. A conflict is
 * recorded on the run (`reservation_conflict`) and answers no refusal: the claim looks on, and
 * the branch is offered again when the other reservation ends. A port that can't be reached
 * refuses the claim `unavailable`. `until`: the deadline the context domain gave the
 * reservation, in ms (0 when it named none that can be read: nothing is confirmed yet).
 */
export async function reservePaths(
  context: DispatchContext,
  v: RunView,
  stage: StageInstance,
  leaseId: LeaseId,
): Promise<
  | { ok: true; held: HeldReservation | undefined; until: number }
  | { ok: false; refusal: Refused | undefined }
> {
  const { engine, clock, ttl, heartbeatMs, onError } = context;
  const port = context.reservations;
  const wanted = port ? pathsToReserve(v, engine.config(v.configDigest), stage) : undefined;
  if (!port || !wanted) return { ok: true, held: undefined, until: 0 };
  const { repository, paths, holder, partition } = wanted;
  const result = await askPaths(context, (signal) =>
    port.reserve(
      {
        key: leaseId,
        ...(holder.kind === "run" && holder.loopBranch && { loopBranch: holder.loopBranch }),
        repository,
        paths,
        holder,
        ttlMs: ttl,
        purpose: `${v.runId}: ${stage.id}'s partition ${partition}`.slice(0, 200),
      },
      signal,
    ),
  );
  if (result?.ok)
    return {
      ok: true,
      held: { reservationId: result.value.reservationId, repository, holder, paths },
      until: deadlineOf(result.value.expiresAt) ?? 0,
    };
  if (result && result.error.code === "conflict" && result.error.conflicts.length > 0) {
    const c = conflictBlock(result.error.conflicts, v.runId, clock());
    const noted = await engine.handle({
      key: `paths-conflict:${leaseId}`,
      stream: runStream(v.runId),
      actor: SYSTEM.scheduler,
      body: {
        type: "reservation_conflict",
        stage,
        paths: c.paths,
        ...(c.conflictsWith === undefined ? {} : { conflictsWith: c.conflictsWith }),
        holders: c.holders,
        retryAt: c.retryAt,
      } as unknown as Json,
    });
    if (!noted.ok) onError(new Error(`path conflict for ${leaseId} not recorded: ${noted.error}`));
    return { ok: false, refusal: undefined };
  }
  const why = result ? result.error.message : "the context service didn't answer";
  return {
    ok: false,
    refusal: refuse("unavailable", `The attempt's paths couldn't be reserved now: ${why}`, {
      retryAfterMs: heartbeatMs,
    }),
  };
}

/** A deadline the port names (an ISO time), in ms; undefined when it isn't one. */
const deadlineOf = (expiresAt: unknown) => {
  const at = typeof expiresAt === "string" ? Date.parse(expiresAt) : Number.NaN;
  return Number.isFinite(at) ? at : undefined;
};

/**
 * Renews a lease's reservation (a heartbeat). Answers the deadline the context domain confirms
 * for it, in ms. Undefined: nothing confirmed it (no port, a refusal, no answer within a
 * heartbeat, or an answer that names no deadline), which is reported. The caller gives the lease
 * no time past the last deadline confirmed (P2-F77, M2).
 */
export async function keepPaths(
  context: DispatchContext,
  held: HeldReservation,
): Promise<number | undefined> {
  const { onError } = context;
  const port = context.reservations;
  const { reservationId, repository, holder } = held;
  const kept = port
    ? await askPaths(context, (signal) =>
        port.heartbeat({ reservationId, repository, holder }, signal),
      )
    : undefined;
  const until = kept?.ok ? deadlineOf(kept.value.expiresAt) : undefined;
  if (until === undefined) {
    const why = !port
      ? "no context service is attached"
      : !kept
        ? "the context service didn't answer"
        : kept.ok
          ? "its answer names no deadline"
          : kept.error.message;
    onError(new Error(`path reservation ${reservationId} wasn't renewed: ${why}`));
  }
  return until;
}

/**
 * The deadline a lease's paths are confirmed held until, after a heartbeat now (P2-F77, M2): the
 * later of what the heartbeat confirms and what the lease's record keeps, since the context
 * domain never moves a deadline earlier. A record from before the deadline was kept counts as
 * confirmed for the lease's own time and no more. Undefined: the lease holds no paths.
 */
export async function pathsUntil(
  context: DispatchContext,
  rec: AccessRecord,
): Promise<number | undefined> {
  if (!rec.reservation) return undefined;
  const confirmed = await keepPaths(context, rec.reservation);
  const known = rec.reservationUntil ?? (await live(context, rec.fence)).expires;
  return Math.max(known, confirmed ?? 0);
}

/**
 * Gives a lease's reservation back. One that can't be given back now (no port, or it didn't
 * answer) lapses on its own, one lease length after its last renewal.
 */
export async function releasePaths(
  context: DispatchContext,
  held: HeldReservation,
  reason: string,
) {
  const { onError } = context;
  const port = context.reservations;
  if (!port) return;
  const { reservationId, repository, holder } = held;
  const freed = await askPaths(context, (signal) =>
    port.release({ reservationId, repository, holder, reason }, signal),
  );
  if (freed && !freed.ok)
    onError(new Error(`path reservation ${reservationId} wasn't released: ${freed.error.message}`));
}
