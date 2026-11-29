import type { Fence } from "@agentrail/core";
import type { AccessRecord } from "../dispatch-records.ts";
import type { DispatchContext } from "./context.ts";
import { renewCapped } from "./lease.ts";

/** Why a claim's handover ended before its assignment was handed out (R1e). */
type Ended = "deadline" | "stale" | "authority";

/**
 * The least an assignment may have left, of its lease and of each grant, when handed out: a
 * quarter of the lease's term, which is the TTL, or the attempt's whole run when its hard cap
 * comes sooner (a TTL longer than the attempt may run, which the cap now cuts, P2-F38).
 */
export const minLeft = (context: DispatchContext, record: AccessRecord) =>
  Math.ceil(Math.min(context.ttl, record.cap - record.grantedAt) / 4);

/**
 * Holds a claim's lease through preparation and handover, with a monotonic deadline for each
 * phase. The lease is renewed every heartbeat (each renewal armed when the last one answered).
 * It ends early when the deadline passes (`deadline`), a renewal finds the fence gone (`stale`),
 * or this node may not renew it (`authority`, which overrides any other reason): renewals stop,
 * `signal` aborts, and a `step` in progress answers at once. What such a step yields when it
 * does arrive goes to its `late`, once the handover is `done` (its own cleanup finished), so a
 * grant opened after the deadline is revoked on arrival. `free` releases the pool's slot the
 * claim reserved, if it reserved one. Once the lease's record names its hard cap (`capAt`), no
 * renewal moves the lease past it.
 *
 * `paths`: the lease's path reservation (P2-F77, P2-F81): the deadline it was taken with (0:
 * none that could be read) and its heartbeat (`keepPaths`). Each renewal renews the paths
 * first, then core's lease with the latest deadline confirmed as its limit, so the lease, and
 * every grant opened at its expiry, stands no further than its paths are confirmed for.
 */
export function handover(
  context: DispatchContext,
  fence: Fence,
  expiresAt: number,
  initialMs = context.handoverMs,
  free: () => void = () => {},
  paths?: { until: number; keep: () => Promise<number | undefined> },
) {
  const { heartbeatMs, timers, mono, handoverMs, onError } = context;
  let until = mono() + initialMs;
  let cap = Number.POSITIVE_INFINITY;
  /** The latest deadline the context domain confirmed for the paths; 0: none yet. */
  let pathsTo = Math.max(0, paths?.until ?? 0);
  /** Whether the latest renewal's heartbeat confirmed them. */
  let pathsKept = false;
  const controller = new AbortController();
  const state: { why?: Ended; renewing: boolean } = { renewing: true };
  let expires = expiresAt;
  let renewTimer: unknown;
  let deadlineTimer: unknown;
  let finished = () => {};
  const cleanedUp = new Promise<void>((resolve) => {
    finished = resolve;
  });
  const aborted = new Promise<undefined>((resolve) =>
    controller.signal.addEventListener("abort", () => resolve(undefined), { once: true }),
  );
  const quiet = () => {
    state.renewing = false;
    timers.clear(renewTimer);
  };
  const end = (why: Ended) => {
    if (state.why !== undefined && why !== "authority") return;
    state.why = why;
    quiet();
    timers.clear(deadlineTimer);
    controller.abort();
  };
  const over = () => {
    if (state.why === undefined && mono() >= until) end("deadline");
    return state.why !== undefined;
  };
  const renew = async () => {
    if (over()) return false;
    if (paths) {
      const confirmed = await paths.keep();
      pathsKept = confirmed !== undefined;
      pathsTo = Math.max(pathsTo, confirmed ?? 0);
      if (over()) return false;
    }
    const renewed = await renewCapped(
      context,
      fence,
      cap,
      undefined,
      pathsTo > 0 ? pathsTo : undefined,
    );
    if (!renewed.ok) {
      end(renewed.error === "not-authority" ? "authority" : "stale");
      return false;
    }
    // Core's own word: the later of what the lease had and the TTL, cut to its bounds.
    expires = Math.min(renewed.lease.expires, cap);
    return !over();
  };
  const arm = () => {
    renewTimer = timers.set(() => {
      void renew()
        .catch(onError)
        .finally(() => {
          if (state.renewing) arm();
        });
    }, heartbeatMs);
  };
  const watch = () => {
    deadlineTimer = timers.set(
      () => {
        if (!over()) watch();
      },
      Math.max(1, Math.ceil(until - mono())),
    );
  };
  arm();
  watch();
  return {
    signal: controller.signal,
    /** Why it ended early; undefined while it runs, and once its assignment is handed out. */
    get why() {
      return state.why;
    },
    /** The lease's expiry as its latest renewal left it. */
    get expires() {
      return expires;
    },
    /**
     * The deadline the lease's paths are confirmed for (P2-F81); undefined for a lease that
     * holds none, and while none is confirmed.
     */
    get pathsUntil() {
      return paths && pathsTo > 0 ? pathsTo : undefined;
    },
    /** Whether the latest renewal's heartbeat confirmed the paths (a lease with none: true). */
    get pathsKept() {
      return !paths || pathsKept;
    },
    over,
    end,
    renew,
    /** Releases the pool's slot this claim reserved (principle 3): its record counts it no more. */
    free,
    /** The lease's hard cap, once its record names it: nothing moves the lease past it. */
    capAt(at: number) {
      cap = at;
      expires = Math.min(expires, at);
    },
    /** Starts the handover while keeping the same renewal loop and fence. */
    startHandover() {
      if (over()) return false;
      timers.clear(deadlineTimer);
      until = mono() + handoverMs;
      watch();
      return true;
    },
    /** Runs `work` under the deadline: its value, or undefined when the handover ended first. */
    async step<T>(
      work: () => Promise<T>,
      late?: (value: T) => unknown,
    ): Promise<{ value: T } | undefined> {
      if (over()) return undefined;
      const running = Promise.resolve().then(work);
      const first = await Promise.race([
        running.then(
          (value) => ({ value }),
          (error: unknown) => ({ error }),
        ),
        aborted,
      ]);
      if (first !== undefined && !over()) {
        if ("error" in first) throw first.error;
        return { value: first.value };
      }
      running
        .then(async (value) => {
          await cleanedUp;
          await late?.(value);
        }, onError)
        .catch(onError);
      return undefined;
    },
    /** Renewals stop: the final commit renews the lease last. The deadline still holds. */
    quiet,
    /** It is over and cleaned up: what arrives late may be revoked now. */
    done() {
      quiet();
      timers.clear(deadlineTimer);
      finished();
    },
  };
}

export type Handover = ReturnType<typeof handover>;
