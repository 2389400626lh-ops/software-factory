import { createHash, type KeyObject, sign, verify } from "node:crypto";
import { canonical } from "@agentrail/core";
import type { EventStore } from "@agentrail/store";
import {
  type OrgFact,
  type OrgHierarchy,
  projectTeam,
  type ScopeRef,
  syncGroupGrants,
  validateHierarchy,
} from "./org.ts";
import { freshGrant, type SsoProof } from "./sso.ts";

const hash = (s: string) => createHash("sha256").update(s).digest("hex");
const domain = "agentrail/org-audit/v1\n";
export type OrgEntry = {
  at: number;
  checkedAt?: number;
  revision: number;
  previous: string;
  ref: string;
  actor: string;
  action: string;
  reason: string;
  affected: ScopeRef[];
  org: OrgHierarchy;
};
export type OrgJournal = { entries: OrgEntry[]; pending: OrgFact[] };
type Change = {
  expectedRevision: number;
  actor: string;
  reason: string;
  action: string;
  next: OrgHierarchy;
};
function canChangeHierarchy(org: OrgHierarchy, next: OrgHierarchy, actor: string, now: number) {
  if (org.orgId !== next.orgId || org.tenantId !== next.tenantId) return false;
  const active = org.grants.filter(
    (g) => g.userId === actor && (g.source === "admin" || freshGrant(g, now)),
  );
  if (active.some((g) => g.scope.kind === "org" && g.role === "org_admin")) return true;
  const teams = new Set(
    active.filter((g) => g.scope.kind === "team" && g.role === "team_admin").map((g) => g.scope.id),
  );
  if (
    !teams.size ||
    canonical(org.teams.map((t) => t.id).sort()) !== canonical(next.teams.map((t) => t.id).sort())
  )
    return false;
  if (
    canonical(org.grants.filter((g) => g.scope.kind === "org")) !==
    canonical(next.grants.filter((g) => g.scope.kind === "org"))
  )
    return false;
  return org.teams.every(
    (t) =>
      teams.has(t.id) || canonical(projectTeam(org, t.id)) === canonical(projectTeam(next, t.id)),
  );
}
/** Store the result atomically in the tenant's serializable control-plane transaction.
 * The first entry must be created by the tenant provisioning service. */
export function appendOrgChange(state: OrgJournal, change: Change, now: number): OrgJournal {
  const { actor, action, reason, next } = change,
    last = state.entries.at(-1);
  validateHierarchy(next);
  if (!actor || !reason || !action) throw Error("Missing org audit metadata");
  if (last && !canChangeHierarchy(last.org, next, actor, now))
    throw Error("Org administration required");
  return recordChange(state, change, now);
}
function recordChange(state: OrgJournal, change: Change, now: number, checkedAt?: number) {
  const { next, actor, action, reason } = change,
    last = state.entries.at(-1);
  if (change.expectedRevision !== (last?.revision ?? 0)) throw Error("Stale org revision");
  const ids = new Set([...next.teams, ...(last?.org.teams ?? [])].map((t) => t.id));
  const affected = [...ids].filter(
    (id) =>
      !last ||
      canonical(projectTeam(next, id)) !== canonical(projectTeam(last.org, id)) ||
      next.teams.some((t) => t.id === id) !== last.org.teams.some((t) => t.id === id),
  );
  const revision = (last?.revision ?? 0) + 1;
  const entry = {
    at: now,
    ...(checkedAt !== undefined && { checkedAt }),
    revision,
    previous: last?.ref ?? hash(domain + canonical([next.tenantId, next.orgId])),
    actor,
    action,
    reason,
    affected: [
      { kind: "org", id: next.orgId },
      ...affected.map((id) => ({ kind: "team" as const, id })),
    ] as ScopeRef[],
    org: next,
  };
  const ref = hash(domain + canonical(entry));
  const pending: OrgFact[] = affected.map((id) => ({
    type: "directory.org_materialized",
    typeVersion: 1,
    payload: { ...projectTeam(next, id), revision, journalRef: ref },
  }));
  return {
    entries: [...state.entries, { ...entry, ref }],
    pending: [...state.pending, ...pending],
  };
}
/** The authoritative per-team revision advances only when that team's grant set or hierarchy changed. */
export function teamOrgRevision(entries: readonly OrgEntry[], teamId: string) {
  return entries.findLast((e) => e.affected.some((s) => s.kind === "team" && s.id === teamId))
    ?.revision;
}
// Deliver under the target team's scope using the supplied idempotency key, then
// acknowledge in the org store. A crash between those writes redelivers the same fact.
export async function deliverOrgFanout(
  fact: OrgFact,
  append: (key: string, fact: OrgFact) => Promise<void>,
  ack: (key: string) => Promise<void>,
) {
  const key = canonical([fact.payload.tenantId, fact.payload.teamId, fact.payload.journalRef]);
  await append(key, fact);
  await ack(key);
}
function anchor(entries: OrgEntry[]) {
  const last = entries.at(-1);
  if (!last) throw Error("Empty org history");
  let previous = hash(domain + canonical([last.org.tenantId, last.org.orgId]));
  for (const [i, { ref, ...e }] of entries.entries()) {
    if (
      e.org.tenantId !== last.org.tenantId ||
      e.org.orgId !== last.org.orgId ||
      e.previous !== previous ||
      e.revision !== i + 1 ||
      ref !== hash(domain + canonical(e))
    )
      throw Error("Invalid org history");
    previous = ref;
  }
  return {
    version: 1,
    tenantId: last.org.tenantId,
    orgId: last.org.orgId,
    count: entries.length,
    tip: last.ref,
    bodySha256: hash(entries.map((e) => `${canonical(e)}\n`).join("")),
  };
}
export function anchorOrgJournal(entries: OrgEntry[], key: KeyObject) {
  if (key.asymmetricKeyType !== "ed25519") throw Error("Expected Ed25519 key");
  const tip = anchor(entries);
  return {
    anchor: tip,
    signature: sign(null, Buffer.from(domain + canonical(tip)), key).toString("base64"),
  };
}
export function verifyOrgJournal(
  entries: OrgEntry[],
  checkpoint: ReturnType<typeof anchorOrgJournal>,
  key: KeyObject,
) {
  try {
    return (
      key.asymmetricKeyType === "ed25519" &&
      canonical(anchor(entries)) === canonical(checkpoint.anchor) &&
      verify(
        null,
        Buffer.from(domain + canonical(checkpoint.anchor)),
        key,
        Buffer.from(checkpoint.signature, "base64"),
      )
    );
  } catch {
    return false;
  }
}

// The hosted store implementation locks the tenant's org row for the entire callback.
export interface OrgStore {
  transaction<T>(
    tenantId: string,
    fn: (state: OrgJournal, save: (next: OrgJournal) => Promise<void>) => Promise<T>,
  ): Promise<T>;
}
/** Local deployments use a dedicated org store, physically separate from each team log.
 * Hosted composition can supply its tenant-scoped control-plane transaction instead. */
export function orgJournalStore(openOrgStore: (tenantId: string) => EventStore): OrgStore {
  return {
    transaction(tenantId, fn) {
      const key = canonical(["org-journal-v1", tenantId]);
      return openOrgStore(tenantId).transaction(async (tx) => {
        const raw = await tx.get("checkpoint", key);
        const state: OrgJournal =
          raw === undefined ? { entries: [], pending: [] } : JSON.parse(raw);
        return fn(state, (next) => tx.put("checkpoint", key, canonical(next)));
      });
    },
  };
}
export function orgControlPlane(store: OrgStore) {
  return {
    async change(tenantId: string, change: Change, now: number) {
      if (change.next.tenantId !== tenantId) throw Error("Invalid tenant");
      return store.transaction(tenantId, async (state, save) => {
        const next = appendOrgChange(state, change, now);
        await save(next);
        return next.entries.at(-1);
      });
    },
    // The identity service calls this with a verified proof and operator-configured mapping.
    // An authoritative disabled-account or group-removal notification supplies empty groups.
    async sync(
      tenantId: string,
      userId: string,
      connectionId: string,
      proof: SsoProof,
      rules: Parameters<typeof syncGroupGrants>[4],
      now: number,
    ) {
      if (!freshGrant(proof, now)) throw Error("Stale SSO proof");
      return store.transaction(tenantId, async (state, save) => {
        const last = state.entries.at(-1);
        if (!last || last.org.tenantId !== tenantId) throw Error("Missing tenant");
        const previous = state.entries.findLast(
          (e) => e.checkedAt !== undefined && e.actor === userId && e.reason === connectionId,
        );
        if (
          previous?.checkedAt !== undefined &&
          (proof.checkedAt < previous.checkedAt ||
            (proof.checkedAt === previous.checkedAt &&
              rules.some((r) => proof.groups.includes(r.group))))
        )
          throw Error("Superseded group check");
        const next = syncGroupGrants(last.org, userId, connectionId, proof, rules);
        await save(
          recordChange(
            state,
            {
              actor: userId,
              action: "sync_groups",
              reason: connectionId,
              expectedRevision: last.revision,
              next,
            },
            now,
            proof.checkedAt,
          ),
        );
      });
    },
    async publish(
      tenantId: string,
      key: KeyObject,
      publish: (checkpoint: ReturnType<typeof anchorOrgJournal>) => Promise<void>,
    ) {
      const checkpoint = await store.transaction(tenantId, async (state) =>
        anchorOrgJournal(state.entries, key),
      );
      if (checkpoint.anchor.tenantId !== tenantId) throw Error("Invalid tenant");
      await publish(checkpoint);
      return checkpoint;
    },
    async drain(tenantId: string, append: (key: string, fact: OrgFact) => Promise<void>) {
      const pending = await store.transaction(tenantId, async (state) => state.pending.slice());
      for (const fact of pending) {
        await deliverOrgFanout(fact, append, async () =>
          store.transaction(tenantId, async (state, save) => {
            await save({
              ...state,
              pending: state.pending.filter(
                (p) =>
                  p.payload.journalRef !== fact.payload.journalRef ||
                  p.payload.teamId !== fact.payload.teamId,
              ),
            });
          }),
        );
      }
    },
  };
}
