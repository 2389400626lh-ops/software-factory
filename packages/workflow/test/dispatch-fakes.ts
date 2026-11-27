/**
 * Fakes for the dispatcher's tests (P2-F28): a git proxy that honours caller-chosen session ids
 * (the Wave 2-0 contract, `GitSessionRequest.id`), keeps closed ids, can reject a close (the
 * contract's `close` rejects when the proxy can't confirm) and can stall an open, a freeze or a
 * close, and can lose a session (factory-net restarted); factory-net's data plane; model tokens;
 * the broker; timers a test fires by hand; and a store that runs a hook after the transaction that
 * makes a chosen write (a lease row, a lease's record, a head). Nothing here is a real credential:
 * tokens are `test-token-…`.
 */
import type { EventStore, StoreTransaction } from "@agentrail/store";
import {
  type BrokerRenewal,
  type GitProxy,
  type GitPushRecord,
  type GitSessionRequest,
  memoryStore,
  type Result,
} from "../src/index.ts";

const ZERO = "0".repeat(40);

/** factory-net's records per session (`maxPushRecords`). */
export const FACTORY_NET_RECORDS = 256;

type Session = {
  id: string;
  request: GitSessionRequest;
  expiresAt: number;
  cap: number;
  frozen: boolean;
  closed: boolean;
  pushes: GitPushRecord[];
  dropped: number;
  head: Record<string, string>;
};

/** A promise and the function that settles it, for a step a test holds back. */
export function gate<T = void>() {
  let open!: (value: T) => void;
  const opened = new Promise<T>((resolve) => {
    open = resolve;
  });
  return { opened, open };
}

/**
 * factory-net's git proxy, as far as leases go. Sessions keep the id the caller chose (or pick
 * `s_<n>`); opening an id again with the same request returns that session, and a closed id is
 * refused (`conflict`). Push records are kept up to `maxRecords` (default factory-net's 256);
 * once full, a push is refused (`record_limit`) and only counted, and `pushes` ends with a
 * `record_limit` marker, as factory-net does. `unbounded: true` keeps every record with no
 * marker (a proxy without factory-net's limit).
 *
 * Faults: `failCloses(n)` makes the next `n` closes reject (the proxy unreachable); `remove(id)`
 * forgets a session (factory-net restarted); `hooks` run once inside the next open (after the
 * session exists: an answer that is lost or late), freeze or close, and may stall it.
 */
export function fakeGitProxy(
  clock: { now: number },
  options: { maxRecords?: number; unbounded?: boolean } = {},
) {
  const sessions = new Map<string, Session>();
  const opened: GitSessionRequest[] = [];
  const closes: string[] = [];
  const hooks: Partial<Record<"opening" | "freezing" | "closing", () => unknown>> = {};
  const once = async (name: keyof typeof hooks) => {
    const hook = hooks[name];
    delete hooks[name];
    await hook?.();
  };
  let n = 0;
  let closeFailures = 0;
  const limit = options.maxRecords ?? FACTORY_NET_RECORDS;
  const fail = (code: string, message: string) => ({
    ok: false as const,
    error: { code, message },
  });
  const sameRequest = (a: GitSessionRequest, b: GitSessionRequest) =>
    a.runId === b.runId &&
    a.stage.id === b.stage.id &&
    a.stage.attempt === b.stage.attempt &&
    a.repo === b.repo &&
    JSON.stringify(a.pushRefs) === JSON.stringify(b.pushRefs);
  const proxy: GitProxy & Required<Pick<GitProxy, "extend" | "freeze">> = {
    async open(request) {
      opened.push(request);
      const id = request.id ?? `s_${++n}`;
      const known = sessions.get(id);
      if (known) {
        if (known.closed || !sameRequest(known.request, request))
          return fail("conflict", "that session id was closed, or opened for another request");
      } else
        sessions.set(id, {
          id,
          request,
          expiresAt: request.expiresAt,
          cap: request.maxExpiresAt ?? request.expiresAt,
          frozen: false,
          closed: false,
          pushes: [],
          dropped: 0,
          head: {},
        });
      await once("opening");
      const s = sessions.get(id) as Session;
      return {
        ok: true,
        value: {
          id,
          remoteUrl: `http://127.0.0.1:7070/${id}/test-secret-${id}`,
          expiresAt: s.expiresAt,
        },
      };
    },
    async pushes(id) {
      const s = sessions.get(id);
      if (!s) return fail("not_found", "no session");
      const records = structuredClone(s.pushes);
      if (s.dropped > 0)
        records.push({
          ref: "[omitted]",
          oldSha: "",
          newSha: "",
          at: clock.now,
          accepted: false,
          reason: `record_limit: ${s.dropped} updates omitted`,
        });
      return { ok: true, value: records };
    },
    async close(id) {
      closes.push(id);
      await once("closing");
      if (closeFailures > 0) {
        closeFailures -= 1;
        throw new Error("factory-net's management socket didn't answer");
      }
      const s = sessions.get(id);
      if (s) s.closed = true;
    },
    async extend(id, expiresAt) {
      const s = sessions.get(id);
      if (!s || s.closed) return fail("not_found", "no session");
      if (expiresAt < s.expiresAt) return fail("conflict", "an extension moves later only");
      if (expiresAt > s.cap) return fail("conflict", "past the session's cap");
      s.expiresAt = expiresAt;
      return { ok: true, value: { expiresAt } };
    },
    async freeze(id) {
      const s = sessions.get(id);
      if (!s) return fail("not_found", "no session");
      await once("freezing");
      s.frozen = true;
      return { ok: true, value: { frozen: true } };
    },
  };
  return {
    proxy,
    hooks,
    /** Every open request, in order. */
    opened,
    /** Every session id a close was asked for, in order. */
    closes,
    session: (id: string) => sessions.get(id),
    sessions: () => [...sessions.values()],
    /** Whether the session would serve a request now, on the proxy's own clock. */
    works(id: string) {
      const s = sessions.get(id);
      return !!s && !s.closed && clock.now < s.expiresAt;
    },
    failCloses(k = 1) {
      closeFailures = k;
    },
    /** factory-net lost the session (it restarted): every call about it is `not_found` now. */
    remove(id: string) {
      sessions.delete(id);
    },
    /** The sandbox pushes `sha` to `ref` through the session. */
    push(id: string, ref: string, sha: string): Result<GitPushRecord> {
      const s = sessions.get(id);
      if (!s) return fail("not_found", "no session");
      if (s.closed || clock.now >= s.expiresAt) return fail("revoked", "the session is closed");
      const full = !options.unbounded && s.pushes.length >= limit;
      const reason = s.frozen
        ? "frozen"
        : full
          ? "record_limit"
          : !s.request.pushRefs.includes(ref)
            ? "ref_not_allowed"
            : undefined;
      const record: GitPushRecord = {
        ref,
        oldSha: s.head[ref] ?? ZERO,
        newSha: sha,
        at: clock.now,
        accepted: reason === undefined,
        ...(reason ? { reason } : {}),
      };
      if (full) s.dropped += 1;
      else s.pushes.push(record);
      if (record.accepted) s.head[ref] = sha;
      return { ok: true, value: record };
    },
  };
}

export type FakeGitProxy = ReturnType<typeof fakeGitProxy>;

/** factory-net's data-plane grants (P2-06), on its clock; `hooks.installing` runs in an install. */
export function fakeDataPlane(clock: { now: number }) {
  const grants = new Map<string, { peerId: string; expiresAt: number; revoked: boolean }>();
  const hooks: Partial<Record<"installing", () => unknown>> = {};
  const ok = { ok: true as const, value: undefined };
  return {
    hooks,
    plane: {
      async installGrant(grant: {
        id: string;
        peerId: string;
        expiresAt: number;
      }): Promise<Result<void>> {
        const hook = hooks.installing;
        delete hooks.installing;
        await hook?.();
        // A revoked id stays revoked: an install that lands after it installs nothing.
        if (grants.get(grant.id)?.revoked) return ok;
        grants.set(grant.id, { peerId: grant.peerId, expiresAt: grant.expiresAt, revoked: false });
        return ok;
      },
      async renewGrant(id: string, expiresAt: number): Promise<Result<void>> {
        const g = grants.get(id);
        if (!g || g.revoked)
          return { ok: false, error: { code: "not_found", message: "no grant" } };
        if (expiresAt > g.expiresAt) g.expiresAt = expiresAt;
        return ok;
      },
      async revokeGrant(id: string): Promise<Result<void>> {
        const g = grants.get(id) ?? { peerId: "", expiresAt: 0, revoked: true };
        g.revoked = true;
        grants.set(id, g);
        return ok;
      },
    },
    grant: (id: string) => grants.get(id),
    /** Whether the grant would forward a request now. */
    live: (id: string) => {
      const g = grants.get(id);
      return !!g && !g.revoked && clock.now < g.expiresAt;
    },
  };
}

/** The model proxy's per-lease tokens, keyed by the dispatcher's id (`mt:<leaseId>`). */
export function fakeModelTokens(clock: { now: number }) {
  const tokens = new Map<string, { expiresAt: number; revoked: boolean }>();
  let n = 0;
  return {
    model: {
      async mint(lease: { id: string; expiresAt: number }) {
        n += 1;
        tokens.set(lease.id, { expiresAt: lease.expiresAt, revoked: false });
        return {
          ok: true as const,
          value: { token: `test-token-model-${n}`, expiresAt: lease.expiresAt },
        };
      },
      async renew(id: string, expiresAt: number) {
        const t = tokens.get(id);
        if (t && !t.revoked && expiresAt > t.expiresAt) t.expiresAt = expiresAt;
        return { ok: true as const, value: undefined };
      },
      async revoke(id: string) {
        const t = tokens.get(id);
        if (t) t.revoked = true;
      },
    },
    valid: (id: string) => {
      const t = tokens.get(id);
      return !!t && !t.revoked && clock.now < t.expiresAt;
    },
  };
}

/** The broker's lease deadlines as its registry answers with no token registered (P2-07). */
export function fakeBroker() {
  const revoked: string[] = [];
  return {
    revoked,
    broker: {
      renewLease: (_runId: string, leaseId: string): BrokerRenewal =>
        revoked.includes(leaseId) ? { status: "ended" } : { status: "no_token" },
      revokeLease: async (_runId: string, leaseId: string) => {
        revoked.push(leaseId);
        return { revoked: 0, failed: 0, pending: 0 };
      },
    },
  };
}

/** Timers a test fires by hand: the dispatcher's renewals, deadlines and bounded waits. */
export function manualTimers() {
  const pending = new Map<number, () => void>();
  let id = 0;
  return {
    set(fn: () => void) {
      id += 1;
      pending.set(id, fn);
      return id;
    },
    clear(handle: unknown) {
      pending.delete(handle as number);
    },
    fire() {
      const fns = [...pending.values()];
      pending.clear();
      for (const fn of fns) fn();
    },
    pending: () => pending.size,
  };
}

/**
 * A store that runs `after` once, after the next transaction with a write `match` accepts (a
 * claim, a renewal or a release of a holder's lease row: `afterLease`), and before its caller
 * hears of it: what another call does then lands between that transaction and the caller's next
 * one, and an `after` that never settles stops that caller there for good (a process killed just
 * after the write). `writes` keeps every key written to the `lease` bucket, in order.
 * `beforeEach(fn)` runs `fn` as each transaction is about to start (a busy store: the time a
 * caller read is stale by the time its transaction runs).
 */
export function hookedStore() {
  const inner = memoryStore();
  type Match = (bucket: string, key: string, value: string) => boolean;
  const hook: { match?: Match; after?: () => Promise<void>; before?: () => void } = {};
  const writes: string[] = [];
  const store: EventStore = {
    close: () => inner.close(),
    async transaction<T>(work: (tx: StoreTransaction) => Promise<T>) {
      hook.before?.();
      let wrote = false;
      const out = await inner.transaction((tx) =>
        work({
          ...tx,
          put(bucket, key, value) {
            if (bucket === "lease") writes.push(key);
            if (hook.match?.(bucket, key, value)) wrote = true;
            return tx.put(bucket, key, value);
          },
        }),
      );
      if (wrote && hook.after) {
        const after = hook.after;
        delete hook.after;
        delete hook.match;
        await after();
      }
      return out;
    },
  };
  const afterWrite = (match: Match, after: () => Promise<void>) => {
    hook.match = match;
    hook.after = after;
  };
  return {
    store,
    writes,
    afterWrite,
    beforeEach(before: (() => void) | undefined) {
      if (before) hook.before = before;
      else delete hook.before;
    },
    /** Runs `after` once, after the next transaction that writes `holder`'s lease row. */
    afterLease(holder: string, after: () => Promise<void>) {
      afterWrite(
        (bucket, key, value) =>
          bucket === "lease" &&
          key.startsWith("run:") &&
          (JSON.parse(value) as { holder?: string }).holder === holder,
        after,
      );
    },
  };
}
