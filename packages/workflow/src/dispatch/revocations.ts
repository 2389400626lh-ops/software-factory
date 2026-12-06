import {
  type AccessRecord,
  accessIn,
  type GrantKind,
  leaseState,
  releasedIn,
  updateIn,
} from "../dispatch-records.ts";
import type { DispatchContext } from "./context.ts";

export const GRANT_KINDS: readonly GrantKind[] = ["git", "model", "dataPlane", "broker"];

/**
 * A revocation's answer that doesn't confirm it: a refusal (`not_found`: it is gone already),
 * or the broker's count of upstream revocations that failed (`RevocationResult.failed`; it keeps
 * those tokens and retries them when asked again). Tokens whose upstream can't revoke at all
 * (`pending` beyond `failed`) lapse on their own: asking again wouldn't revoke them.
 */
const unconfirmed = (value: unknown) => {
  if (!value || typeof value !== "object") return false;
  if ("ok" in value && value.ok === false)
    return (value as { error?: { code?: unknown } }).error?.code !== "not_found";
  const failed = (value as { failed?: unknown }).failed;
  return typeof failed === "number" && failed > 0;
};

/** The broker's own word on when its failed tokens lapse (epoch seconds), in ms. */
const brokerLapse = (value: unknown) => {
  const until = (value as { pendingUntil?: unknown } | undefined)?.pendingUntil;
  return typeof until === "number" && Number.isFinite(until) ? until * 1000 : undefined;
};

/**
 * A revocation that reached every token it could, with tokens left that no upstream can revoke
 * (`failed: 0, pending: n > 0`) and a time they lapse that hasn't come: kept as an expiry-only
 * entry until then (R1e). Undefined: nothing is left.
 */
const lapsingUntil = (context: DispatchContext, value: unknown) => {
  const { clock } = context;
  const v = value as { failed?: unknown; pending?: unknown } | undefined;
  if (!v || typeof v !== "object" || v.failed !== 0) return undefined;
  if (typeof v.pending !== "number" || v.pending <= 0) return undefined;
  const until = brokerLapse(value);
  return until !== undefined && until > clock() ? until : undefined;
};

/** The grants a lease holds, whatever adapters this process was started with. */
export function holds(context: DispatchContext, record: AccessRecord): GrantKind[] {
  const { access } = context;
  const kinds: GrantKind[] = [];
  if (record.git) kinds.push("git");
  if (record.model) kinds.push("model");
  if (record.dataPlane) kinds.push("dataPlane");
  if (record.broker ?? access.broker !== undefined) kinds.push("broker");
  return kinds;
}

/** How to revoke one grant here; undefined: this process has no adapter for it (yet). */
function revocation(
  context: DispatchContext,
  record: AccessRecord,
  kind: GrantKind,
): (() => Promise<unknown>) | undefined {
  const { access } = context;
  const { git, model, dataPlane: plane, broker } = access;
  switch (kind) {
    case "git": {
      const id = record.git?.sessionId;
      return git && id !== undefined ? () => git.proxy.close(id) : undefined;
    }
    case "model": {
      const id = record.model?.id;
      return model && id !== undefined ? () => model.revoke(id) : undefined;
    }
    case "dataPlane": {
      const id = record.dataPlane?.grantId;
      return plane && id !== undefined ? () => plane.revokeGrant(id, record.cap) : undefined;
    }
    case "broker":
      return broker ? () => broker.revokeLease(record.runId, record.leaseId) : undefined;
  }
}

/**
 * A revocation's result: the grants it `tried`, those whose revocation isn't confirmed
 * (`kinds`), the broker's word on when their tokens lapse, and the grants revoked as far as they
 * can be whose tokens left lapse on their own (`lapsing`, R1e).
 */
type Pending = {
  tried: GrantKind[];
  kinds: GrantKind[];
  lapses: Partial<Record<GrantKind, number>>;
  lapsing: Partial<Record<GrantKind, number>>;
};

const flight = (leaseId: string, kind: GrantKind) => JSON.stringify([leaseId, kind]);

/** Whether a revocation of the lease's grant is in flight in this process. */
export const flying = (context: DispatchContext, leaseId: string, kind: GrantKind) =>
  (context.revoking.get(flight(leaseId, kind)) ?? 0) > 0;

export const take = (context: DispatchContext, leaseId: string, kind: GrantKind) => {
  const { revoking } = context;
  const key = flight(leaseId, kind);
  revoking.set(key, (revoking.get(key) ?? 0) + 1);
};

export const land = (context: DispatchContext, leaseId: string, kind: GrantKind) => {
  const { revoking } = context;
  const key = flight(leaseId, kind);
  const n = (revoking.get(key) ?? 1) - 1;
  if (n > 0) revoking.set(key, n);
  else revoking.delete(key);
};

/**
 * Revokes one grant of the lease by its own adapter, and says what it leaves owed: a
 * revocation that failed, or one this process has no adapter for (a restart without the data
 * plane, say). Each lapses on its own clock anyway, but until then it is kept and retried, by
 * its own adapter only (H7, R1c).
 */
async function revokeOne(
  context: DispatchContext,
  record: AccessRecord,
  kind: GrantKind,
): Promise<Pending> {
  const { onError } = context;
  const pending: Pending = { tried: [kind], kinds: [], lapses: {}, lapsing: {} };
  const step = revocation(context, record, kind);
  if (!step) {
    pending.kinds.push(kind);
    return pending;
  }
  try {
    const value = await step();
    if (unconfirmed(value)) {
      onError(new Error(`${record.leaseId}: ${kind} wasn't revoked: ${JSON.stringify(value)}`));
      pending.kinds.push(kind);
      const lapse = kind === "broker" ? brokerLapse(value) : undefined;
      if (lapse !== undefined) pending.lapses[kind] = lapse;
    } else {
      const until = kind === "broker" ? lapsingUntil(context, value) : undefined;
      if (until !== undefined) pending.lapsing[kind] = until;
    }
  } catch (error) {
    onError(error);
    pending.kinds.push(kind);
  }
  return pending;
}

/**
 * Revokes each of `kinds`, each settling its own debt on the lease's record, under writer
 * authority, as its adapter answers (principle 3, P2-F27): one that stalls holds back none of
 * the others. `held`: the caller already counts these revocations in flight.
 */
export function revokeEach(
  context: DispatchContext,
  record: AccessRecord,
  kinds: readonly GrantKind[],
  held = false,
) {
  const { core } = context;
  return Promise.all(
    kinds.map(async (kind) => {
      if (!held) take(context, record.leaseId, kind);
      try {
        const pending = await revokeOne(context, record, kind);
        await core.leases.under((tx) =>
          updateIn(tx, record.leaseId, (r) => owe(context, r, pending)),
        );
      } finally {
        land(context, record.leaseId, kind);
      }
    }),
  ).then(() => undefined);
}

/**
 * `r` as it owes now (R1e): what it owed, less the grants just tried, plus those whose
 * revocation `pending` didn't confirm, each with the broker's word on when it lapses; and the
 * grants whose tokens left lapse on their own, each kept until its time (a grant just tried
 * keeps only what this revocation said). Another grant's debt, added meanwhile (one that arrived
 * after its handover ended), is never dropped.
 */
function owe(context: DispatchContext, r: AccessRecord, pending: Pending): AccessRecord {
  const { clock } = context;
  const { unrevoked: _u, lapses: _l, lapsing: _g, ...rest } = r;
  const now = clock();
  const kinds = [
    ...new Set([
      ...(r.unrevoked ?? []).filter((k) => !pending.tried.includes(k)),
      ...pending.kinds,
    ]),
  ];
  const lapses: Partial<Record<GrantKind, number>> = {};
  for (const kind of kinds) {
    const until = Math.max(r.lapses?.[kind] ?? 0, pending.lapses[kind] ?? 0);
    if (until > 0) lapses[kind] = until;
  }
  const lapsing: Partial<Record<GrantKind, number>> = {};
  for (const kind of GRANT_KINDS) {
    if (kinds.includes(kind)) continue;
    const until = pending.tried.includes(kind)
      ? pending.lapsing[kind]
      : Math.max(r.lapsing?.[kind] ?? 0, pending.lapsing[kind] ?? 0);
    if (until !== undefined && until > now) lapsing[kind] = until;
  }
  return {
    ...rest,
    ...(kinds.length > 0 ? { unrevoked: kinds } : {}),
    ...(Object.keys(lapses).length > 0 ? { lapses } : {}),
    ...(Object.keys(lapsing).length > 0 ? { lapsing } : {}),
  };
}

/**
 * When a pending grant has lapsed on its own clock: past the hard cap and the session's one TTL
 * after it, or the later time its adapter gave. Never the broker's on the cap alone (R1a-H7,
 * R1c-H3): its upstream tokens keep their own expiry, past the lease's cap, so a broker
 * revocation is owed until the broker confirms it, or gave the time its tokens lapse
 * (`pendingUntil`) and that time has come. A broker absent at the close is asked when it is back.
 */
const lapsed = (context: DispatchContext, r: AccessRecord, kind: GrantKind, now: number) => {
  const { ttl } = context;
  const until = r.lapses?.[kind];
  if (kind === "broker") return until !== undefined && now >= until;
  return now >= Math.max(r.cap + ttl, until ?? 0);
};

/**
 * A grant that arrived after its handover ended (R1e): recorded on the lease (`patch`), by the
 * node that may write the store at that moment (principle 5: writer authority checked now, in
 * the transaction that records it, never taken from why the handover ended). The release state
 * is read in that transaction too (P2-20 blocker 8): only a lease whose cleanup has begun (its
 * record closed, its release recorded, or its fence gone) has the grant owed and revoked on
 * arrival. A release the log refused (its clock ahead, R1f-M2) left the lease standing, so its
 * late grant is only noted, and goes with the lease's other grants when the lease is closed (the
 * sweep, once it runs out). Owed to the sweep if the revocation isn't confirmed.
 */
export async function revokeLate(
  context: DispatchContext,
  leaseId: string,
  kind: GrantKind,
  patch: (r: AccessRecord) => AccessRecord = (r) => r,
) {
  const { core, clock } = context;
  take(context, leaseId, kind);
  try {
    const noted = await core.leases.under(async (tx) => {
      const r = await accessIn(tx, leaseId);
      if (!r) return undefined;
      const over =
        r.closed !== undefined ||
        (await releasedIn(tx, leaseId)) ||
        !(await leaseState(tx, r.fence, clock())).live;
      const next = await updateIn(tx, leaseId, (x) => {
        const y = patch(x);
        return over ? { ...y, unrevoked: [...new Set([...(y.unrevoked ?? []), kind])] } : y;
      });
      return over ? next : undefined;
    });
    if (!noted.ok || !noted.value) return;
    const pending = await revokeOne(context, noted.value, kind);
    await core.leases.under((tx) => updateIn(tx, leaseId, (r) => owe(context, r, pending)));
  } finally {
    land(context, leaseId, kind);
  }
}

/**
 * Retries the revocations not yet confirmed, each by its own adapter, and none still in flight
 * here (P2-F27). A grant this process has no adapter for stays pending; one that has lapsed on
 * its own clock is dropped, since nothing is left to revoke. An expiry-only entry is never asked
 * again, and goes at its time (R1e). A live lease's close that still owes its head (a restart, a
 * stalled freeze: P2-20 blockers 3 and 7) is resumed (`finish`), and its session revoked only
 * after it. Returns the adapters' work, which the sweep waits for with its own (M1).
 */
export async function retryRevocations(
  context: DispatchContext,
  finish: (context: DispatchContext, record: AccessRecord) => Promise<unknown>,
): Promise<Promise<unknown>[]> {
  const { core, records, clock } = context;
  const work: Promise<unknown>[] = [];
  for (const rec of await records.unrevoked()) {
    const now = clock();
    const owed = (rec.unrevoked ?? []).filter(
      (kind) => !flying(context, rec.leaseId, kind) && !(rec.closing && kind === "git"),
    );
    const gone = owed.filter((kind) => lapsed(context, rec, kind, now));
    const due = owed.filter((kind) => !lapsed(context, rec, kind, now));
    // The lapsed ones go, with the expiry-only entries whose time has come; and writer
    // authority is checked just before the adapters are asked (principle 5).
    const checked = await core.leases.under((tx) =>
      updateIn(tx, rec.leaseId, (r) =>
        owe(context, r, { tried: gone, kinds: [], lapses: {}, lapsing: {} }),
      ),
    );
    if (!checked.ok) break;
    if (due.length > 0) work.push(revokeEach(context, rec, due));
    if (rec.closing) work.push(finish(context, rec));
  }
  return work;
}
