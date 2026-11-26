/**
 * Fakes for the worker protocol's tests (P2-02): a loopback transport that carries every request
 * and answer as bytes (so everything crosses as JSON) and can lose an answer after the coordinator
 * acted on it; a git proxy that records pushes and enforces its sessions' expiry, freeze and close
 * on its own clock; factory-net's data plane; and a model-token minter. Nothing here is a real
 * credential: tokens are `test-token-…`.
 */
import type { GitProxy, GitPushRecord, GitSessionRequest, Result } from "@agentrail/workflow";
import {
  type InboundPeerRequest,
  NODE_HEADER,
  type PeerIdentity,
  type PeerRequest,
  type PeerResponse,
  type PeerTransport,
  type SyncRoutes,
} from "../src/contract.ts";

/**
 * A transport straight into the coordinator's routes, as `identity` (what the transport proved).
 * Like the real transports it sends the path as given, so a client that leaves out the route's
 * prefix fails here as it would in production. `lose(n)` makes the next `n` requests reach the
 * coordinator and act, and their answers vanish.
 */
export function loopback(routes: () => SyncRoutes, identity: PeerIdentity) {
  let losing = 0;
  let down = false;
  /** Per route: the next answers to lose after the coordinator acted, or requests to drop. */
  const faults: { path: string; n: number; how: "lose" | "drop" }[] = [];
  const fault = (path: string) => {
    const f = faults.find((x) => x.n > 0 && path.startsWith(x.path));
    if (f) f.n -= 1;
    return f?.how;
  };
  const requests: string[] = [];
  const transport: PeerTransport = {
    async request(_peer, request: PeerRequest) {
      if (down) return { ok: false, error: { code: "unreachable", message: "coordinator down" } };
      const how = fault(request.path);
      if (how === "drop")
        return { ok: false, error: { code: "unreachable", message: "the request was lost" } };
      const inbound: InboundPeerRequest = {
        method: request.method,
        path: request.path,
        headers: Object.fromEntries(
          Object.entries({ ...request.headers, [NODE_HEADER]: identity.node }).map(([k, v]) => [
            k.toLowerCase(),
            v,
          ]),
        ),
        body: request.body ? new Uint8Array(request.body) : new Uint8Array(),
        signal: request.signal ?? new AbortController().signal,
      };
      requests.push(inbound.path);
      const answer: PeerResponse = await routes().handle(identity, inbound);
      if (losing > 0 || how === "lose") {
        if (how !== "lose") losing -= 1;
        return { ok: false, error: { code: "timeout", message: "the answer was lost" } };
      }
      return {
        ok: true,
        value: {
          status: answer.status,
          headers: answer.headers,
          body: new Uint8Array(answer.body),
        },
      };
    },
  };
  return {
    transport,
    requests,
    lose(n = 1) {
      losing = n;
    },
    /** The next `n` answers to requests under `path` are lost after the coordinator acted. */
    loseOn(path: string, n = 1) {
      faults.push({ path, n, how: "lose" });
    },
    /** The next `n` requests under `path` never reach the coordinator. */
    dropOn(path: string, n = 1) {
      faults.push({ path, n, how: "drop" });
    },
    /** The coordinator is unreachable (stopped, or the laptop is offline). */
    offline(value = true) {
      down = value;
    },
  };
}

type Session = {
  id: string;
  request: GitSessionRequest;
  expiresAt: number;
  cap: number;
  frozen: boolean;
  closed: boolean;
  pushes: GitPushRecord[];
  head: Record<string, string>;
};

const ZERO = "0".repeat(40);

/**
 * factory-net's git proxy, as far as leases go: sessions per attempt, exact refs only, an expiry
 * on its own clock that `extend` moves later (never past the cap), `freeze`, and push records
 * kept after the session closes. `push` is the sandbox pushing through a session's URL.
 *
 * Options: `maxRecords` keeps that many records per session and then, as factory-net does, one
 * summary marked `record_limit`; `freeze: false` is a proxy without `freeze`; `onFreeze` runs
 * while a freeze is in progress (a slow one).
 */
export function fakeGitProxy(
  clock: { now: number },
  options: { maxRecords?: number; freeze?: boolean; onFreeze?: () => void } = {},
) {
  const sessions = new Map<string, Session>();
  const dropped = new Map<string, { n: number; at: number }>();
  let n = 0;
  const fail = (code: string, message: string) => ({
    ok: false as const,
    error: { code, message },
  });
  const proxy: GitProxy & Required<Pick<GitProxy, "extend" | "freeze">> = {
    async open(request) {
      n += 1;
      const id = `s_${n}`;
      sessions.set(id, {
        id,
        request,
        expiresAt: request.expiresAt,
        cap: request.maxExpiresAt ?? request.expiresAt,
        frozen: false,
        closed: false,
        pushes: [],
        head: {},
      });
      return {
        ok: true,
        value: {
          id,
          remoteUrl: `http://127.0.0.1:7070/${id}/test-secret-${n}`,
          expiresAt: request.expiresAt,
        },
      };
    },
    async pushes(id) {
      const s = sessions.get(id);
      if (!s) return fail("not_found", "no session");
      const records = structuredClone(s.pushes);
      const d = dropped.get(id);
      if (d)
        records.push({
          ref: "[omitted]",
          oldSha: "",
          newSha: "",
          at: d.at,
          accepted: false,
          reason: `record_limit: ${d.n} updates omitted`,
        });
      return { ok: true, value: records };
    },
    async close(id) {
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
      options.onFreeze?.();
      s.frozen = true;
      return { ok: true, value: { frozen: true } };
    },
  };
  if (options.freeze === false) delete (proxy as Partial<typeof proxy>).freeze;
  return {
    proxy,
    session: (id: string) => sessions.get(id),
    sessions: () => [...sessions.values()],
    /** Whether the session would serve a request now, on the proxy's own clock. */
    works(id: string) {
      const s = sessions.get(id);
      return !!s && !s.closed && clock.now < s.expiresAt;
    },
    /** The sandbox pushes `sha` to `ref` through the session. */
    push(id: string, ref: string, sha: string): Result<GitPushRecord> {
      const s = sessions.get(id);
      if (!s) return fail("not_found", "no session");
      const oldSha = s.head[ref] ?? ZERO;
      const reason = s.closed
        ? "revoked"
        : clock.now >= s.expiresAt
          ? "expired"
          : s.frozen
            ? "frozen"
            : !s.request.pushRefs.includes(ref)
              ? "ref_not_allowed"
              : undefined;
      // A closed or expired session's URL no longer answers: nothing is recorded.
      if (reason === "revoked" || reason === "expired") return fail(reason, `session ${reason}`);
      const record: GitPushRecord = {
        ref,
        oldSha,
        newSha: sha,
        at: clock.now,
        accepted: reason === undefined,
        ...(reason ? { reason } : {}),
      };
      if (options.maxRecords !== undefined && s.pushes.length >= options.maxRecords) {
        const d = dropped.get(id) ?? { n: 0, at: 0 };
        dropped.set(id, { n: d.n + 1, at: clock.now });
      } else s.pushes.push(record);
      if (record.accepted) s.head[ref] = sha;
      return { ok: true, value: record };
    },
  };
}

export type FakeGitProxy = ReturnType<typeof fakeGitProxy>;

/**
 * factory-net's data plane grants (P2-06): a lease's relay access, on factory-net's clock. As
 * factory-net does, a renewal never moves a grant past the `maxExpiresAt` it was installed with
 * (without one, past its first expiry).
 */
export function fakeDataPlane(clock: { now: number }) {
  const grants = new Map<
    string,
    {
      peerId: string;
      expiresAt: number;
      maxExpiresAt: number;
      gitSessionId?: string;
      modelToken?: string;
      revoked: boolean;
    }
  >();
  let failing = 0;
  let ambiguous = 0;
  let revokeFailing = 0;
  const ok = { ok: true as const, value: undefined };
  const down = {
    ok: false as const,
    error: { code: "unavailable", message: "factory-net is down" },
  };
  return {
    plane: {
      async installGrant(grant: {
        id: string;
        peerId: string;
        expiresAt: number;
        maxExpiresAt?: number;
        gitSessionId?: string;
        modelToken?: string;
      }): Promise<Result<void>> {
        if (failing > 0) {
          failing -= 1;
          return down;
        }
        const maxExpiresAt = grant.maxExpiresAt ?? grant.expiresAt;
        if (maxExpiresAt < grant.expiresAt)
          return { ok: false, error: { code: "bad_request", message: "cap before expiry" } };
        grants.set(grant.id, { ...grant, maxExpiresAt, revoked: false });
        if (ambiguous > 0) {
          // Installed, but the answer says otherwise (a reply lost after the install).
          ambiguous -= 1;
          return down;
        }
        return ok;
      },
      async renewGrant(id: string, expiresAt: number): Promise<Result<void>> {
        const g = grants.get(id);
        if (!g || g.revoked || clock.now >= g.expiresAt)
          return { ok: false, error: { code: "not_found", message: "no grant" } };
        if (expiresAt > g.maxExpiresAt)
          return { ok: false, error: { code: "bad_request", message: "past the grant's cap" } };
        if (expiresAt > g.expiresAt) g.expiresAt = expiresAt;
        return ok;
      },
      async revokeGrant(id: string): Promise<Result<void>> {
        if (revokeFailing > 0) {
          revokeFailing -= 1;
          return down;
        }
        const g = grants.get(id);
        if (g) g.revoked = true;
        return ok;
      },
    },
    grant: (id: string) => grants.get(id),
    grants: () => [...grants.entries()].map(([id, g]) => ({ id, ...g })),
    /** Whether a request from `peerId` for the session would be forwarded now. */
    allows(peerId: string, gitSessionId: string) {
      return [...grants.values()].some(
        (g) =>
          !g.revoked &&
          g.peerId === peerId &&
          g.gitSessionId === gitSessionId &&
          clock.now < g.expiresAt,
      );
    },
    failNext(n = 1) {
      failing = n;
    },
    /** The next `n` installs take effect but answer that they failed. */
    ambiguousNext(n = 1) {
      ambiguous = n;
    },
    /** The next `n` revocations fail, leaving the grant in place. */
    failRevokes(n = 1) {
      revokeFailing = n;
    },
  };
}

/**
 * The model proxy's per-lease tokens (P2-20), keyed by the id the dispatcher gives each
 * (`mt:<leaseId>`, recorded before the mint, P2-F27). `minted`: their ids, in mint order.
 */
export function fakeModelTokens(clock: { now: number }) {
  const tokens = new Map<string, { token: string; expiresAt: number; revoked: boolean }>();
  const minted: string[] = [];
  let n = 0;
  let failing = 0;
  return {
    model: {
      async mint(lease: { id: string; leaseId: string; expiresAt: number }) {
        if (failing > 0) {
          failing -= 1;
          return {
            ok: false as const,
            error: { code: "unavailable", message: "the model proxy refused" },
          };
        }
        n += 1;
        const token = `test-token-model-${n}`;
        tokens.set(lease.id, { token, expiresAt: lease.expiresAt, revoked: false });
        minted.push(lease.id);
        return { ok: true as const, value: { token, expiresAt: lease.expiresAt } };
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
    token: (id: string) => tokens.get(id),
    /** The id of the `k`-th token minted (from 1); "" before it is. */
    nth: (k: number) => minted[k - 1] ?? "",
    valid: (id: string) => {
      const t = tokens.get(id);
      return !!t && !t.revoked && clock.now < t.expiresAt;
    },
    failNext(k = 1) {
      failing = k;
    },
  };
}

/** Timers a test fires by hand: the worker runner's deadline timers never run on their own. */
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
    /** How many are set and not yet fired or cleared. */
    pending: () => pending.size,
  };
}
