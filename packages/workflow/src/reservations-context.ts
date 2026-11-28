/**
 * `PathReservations` over the team context service (P2-40b): what `factory up` gives the
 * dispatcher (`DispatcherOptions.reservations`, or `reserveThrough`), built over
 * `@agentrail/context`'s `contextService` once it is attached to the engine.
 *
 * This package doesn't depend on `@agentrail/context`, so the service is named by its shape
 * (`ReservationWrites`); the context service fits it as it is. The context domain decides each
 * reservation in one transaction, so two attempts never both take overlapping paths, and it
 * compares every deadline with its own clock: a reservation nothing renews is free the moment
 * its deadline passes.
 *
 * - **Keys.** A reservation's id is made by the service from its key (`reserve:<lease id>`), so a
 *   retried reserve names the same one. Each heartbeat is a command of its own, keyed by the time
 *   it was sent; a release is keyed by the reservation.
 * - **Lease lengths** outside what the context domain takes (1 s to 1 h) are brought within it.
 * - **Refusals.** `conflict` with its reservations is the port's `conflict`. A reserve retried
 *   for a reservation that is live (`duplicate`) answers that reservation. Every other refusal,
 *   and a service that throws, is `unavailable`: the attempt is offered again, never run without
 *   its paths.
 */
import type { Actor, ContextReservationHolder } from "@agentrail/contracts";
import type { PathReservationConflict, PathReservations } from "./contract.ts";
import { errorText } from "./dispatch-request.ts";
import { SYSTEM } from "./domain.ts";

type WriteBy = { key: string; actor: Actor };
type WriteAnswer =
  | { ok: true; events: readonly string[] }
  | {
      ok: false;
      error: string;
      detail?: string;
      conflicts?: readonly PathReservationConflict[];
    };
type Lease = { reservationId: string; repository: string; holder: ContextReservationHolder };

/** The part of the context service the port is built over (`ContextService` fits it). */
export type ReservationWrites = {
  reserve(
    by: WriteBy,
    reservation: {
      repository: string;
      paths: string[];
      holder: ContextReservationHolder;
      ttlMs?: number;
      purpose?: string;
    },
  ): Promise<WriteAnswer & { reservationId: string }>;
  heartbeat(by: WriteBy, lease: Lease): Promise<WriteAnswer>;
  release(by: WriteBy, lease: Lease & { reason?: string }): Promise<WriteAnswer>;
  /** The reservations held now, each with its deadline. */
  reservations(query?: {
    repository?: string;
  }): Promise<readonly { id: string; expiresAt: string }[]>;
};

/** What the context domain takes between two heartbeats (`RESERVATION_LIMITS`). */
const TTL = { min: 1_000, max: 3_600_000 };

export function contextReservations(
  service: ReservationWrites,
  options: {
    clock?: () => number;
    /** Who writes them: the coordinator's scheduler, which holds them for its runs' leases. */
    actor?: Actor;
  } = {},
): PathReservations {
  const clock = options.clock ?? Date.now;
  const actor = options.actor ?? SYSTEM.scheduler;
  const unavailable = (message: string) => ({
    ok: false as const,
    error: { code: "unavailable" as const, message },
  });
  const said = (answer: Extract<WriteAnswer, { ok: false }>) =>
    answer.detail === undefined ? answer.error : `${answer.error}: ${answer.detail}`;
  /** The deadline the service holds for a reservation now; `fallback` when it can't be read. */
  async function deadline(repository: string, reservationId: string, fallback: number) {
    try {
      const held = (await service.reservations({ repository })).find((r) => r.id === reservationId);
      if (held) return held.expiresAt;
    } catch {
      // The write landed; only its deadline couldn't be read back.
    }
    return new Date(fallback).toISOString();
  }
  return {
    async reserve(request, signal) {
      if (signal.aborted) return unavailable("the reservation was given up before it was asked");
      const ttlMs = Math.min(Math.max(Math.floor(request.ttlMs), TTL.min), TTL.max);
      try {
        const answer = await service.reserve(
          { key: `reserve:${request.key}`, actor },
          {
            repository: request.repository,
            paths: [...request.paths],
            holder: request.holder,
            ttlMs,
            ...(request.purpose === undefined ? {} : { purpose: request.purpose }),
          },
        );
        const { reservationId } = answer;
        if (answer.ok || answer.error === "duplicate")
          return {
            ok: true,
            value: {
              reservationId,
              expiresAt: await deadline(request.repository, reservationId, clock() + ttlMs),
            },
          };
        if (answer.error === "conflict" && (answer.conflicts?.length ?? 0) > 0)
          return {
            ok: false,
            error: {
              code: "conflict",
              message: "Another holder's reservation overlaps these paths.",
              conflicts: (answer.conflicts ?? []).map((c) => ({
                reservationId: c.reservationId,
                holder: c.holder,
                expiresAt: c.expiresAt,
                paths: c.paths.map((p) => ({ mine: p.mine, theirs: p.theirs })),
              })),
            },
          };
        return unavailable(`the context service refused the reservation (${said(answer)})`);
      } catch (error) {
        return unavailable(errorText(error));
      }
    },
    async heartbeat(lease, signal) {
      if (signal.aborted) return unavailable("the renewal was given up before it was asked");
      const { reservationId, repository, holder } = lease;
      try {
        const now = clock();
        const answer = await service.heartbeat(
          { key: `heartbeat:${reservationId}:${now}`, actor },
          { reservationId, repository, holder },
        );
        if (!answer.ok)
          return unavailable(`the context service refused the renewal (${said(answer)})`);
        return { ok: true, value: { expiresAt: await deadline(repository, reservationId, now) } };
      } catch (error) {
        return unavailable(errorText(error));
      }
    },
    async release(lease, signal) {
      if (signal.aborted) return unavailable("the release was given up before it was asked");
      const { reservationId, repository, holder, reason } = lease;
      try {
        const answer = await service.release(
          { key: `release:${reservationId}`, actor },
          { reservationId, repository, holder, ...(reason === undefined ? {} : { reason }) },
        );
        if (!answer.ok)
          return unavailable(`the context service refused the release (${said(answer)})`);
        return { ok: true, value: { released: answer.events.length > 0 } };
      } catch (error) {
        return unavailable(errorText(error));
      }
    },
  };
}
