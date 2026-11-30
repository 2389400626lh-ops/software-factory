import { createHash, type KeyObject, sign, verify } from "node:crypto";
import { canonical } from "@agentrail/core";
import type { EventStore } from "@agentrail/store";
import {
  type OrgFact,
  type OrgGrant,
  type OrgHierarchy,
  projectTeam,
  type ScopeRef,
  syncGroupGrants,
  validateHierarchy,
} from "./org.ts";
import { freshGrant, type SsoProof } from "./sso.ts";

const hash = (s: string) => createHash("sha256").update(s).digest("hex");
const domain = "agentrail/org-audit/v1\n";
type Freshness = { checkedAt: number; expiresAt: number };
type Assignment =
  | Extract<OrgGrant, { source: "admin" }>
  | (Omit<Extract<OrgGrant, { source: "sso" }>, keyof Freshness> & Partial<Freshness>);
type JournalHierarchy = Omit<OrgHierarchy, "grants"> & { grants: Assignment[] };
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
  org: JournalHierarchy;
};
export type OrgJournal = {
  entries: OrgEntry[];
  pending: OrgFact[];
  freshness?: Record<string, Freshness>;
  lastChecks?: Record<string, number>;
};
const freshnessKey = (userId: string, connectionId: string) => canonical([userId, connectionId]);
function assignment(g: Assignment): Assignment {
  if (g.source === "admin") return g;
  const { checkedAt: _, expiresAt: __, ...binding } = g;
  return binding;
}
function currentOrg(org: JournalHierarchy, state: OrgJournal): OrgHierarchy {
  return {
    ...org,
    grants: org.grants.map((g) => {
      if (g.source === "admin") return g;
      const window = state.freshness?.[canonical(assignment(g))];
      // v1 journal entries embed the original proof window.
      return {
        ...g,
        checkedAt: window?.checkedAt ?? g.checkedAt ?? 0,
        expiresAt: window?.expiresAt ?? g.expiresAt ?? 0,
      };
    }),
  };
}
function sortedGrants(grants: Assignment[]) {
  return grants.map((g) => canonical(g)).sort();
}
function deliveryKey(fact: OrgFact) {
  return canonical([
    fact.payload.tenantId,
    fact.payload.teamId,
    fact.payload.journalRef,
    hash(canonical(fact.payload.grants)),
  ]);
}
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
  if (last && !canChangeHierarchy(currentOrg(last.org, state), next, actor, now))
    throw Error("Org administration required");
  return recordChange(state, change, now);
}
function recordChange(state: OrgJournal, change: Change, now: number) {
  const { next, actor, action, reason } = change,
    last = state.entries.at(-1);
  if (change.expectedRevision !== (last?.revision ?? 0)) throw Error("Stale org revision");
  const current = last && currentOrg(last.org, state);
  const ids = new Set([...next.teams, ...(current?.teams ?? [])].map((t) => t.id));
  const affected: string[] = [],
    refreshed: string[] = [];
  for (const id of ids) {
    const before = current && projectTeam(current, id),
      after = projectTeam(next, id);
    if (
      !before ||
      canonical(before.projects) !== canonical(after.projects) ||
      next.teams.some((t) => t.id === id) !== current?.teams.some((t) => t.id === id) ||
      canonical(sortedGrants(before.grants.map(assignment))) !==
        canonical(sortedGrants(after.grants.map(assignment)))
    )
      affected.push(id);
    else if (canonical(sortedGrants(before.grants)) !== canonical(sortedGrants(after.grants)))
      refreshed.push(id);
  }
  const freshness: Record<string, Freshness> = {};
  for (const g of next.grants)
    if (g.source === "sso")
      freshness[canonical(assignment(g))] = { checkedAt: g.checkedAt, expiresAt: g.expiresAt };
  const org = { ...next, grants: next.grants.map(assignment) };
  const changed =
    !last ||
    affected.length > 0 ||
    canonical(sortedGrants(org.grants)) !==
      canonical(sortedGrants(last.org.grants.map(assignment)));
  const entries = [...state.entries];
  if (changed) {
    const entry = {
      at: now,
      revision: entries.length + 1,
      previous: last?.ref ?? hash(domain + canonical([next.tenantId, next.orgId])),
      actor,
      action,
      reason,
      affected: [
        { kind: "org", id: next.orgId },
        ...affected.map((id) => ({ kind: "team", id })),
      ] as ScopeRef[],
      org,
    };
    entries.push({ ...entry, ref: hash(domain + canonical(entry)) });
  }
  const pending = [...state.pending];
  for (const id of [...affected, ...refreshed]) {
    const revision = teamOrgRevision(entries, id);
    const entry = revision && entries[revision - 1];
    if (!entry) throw Error("Missing team org revision");
    pending.push({
      type: "directory.org_materialized",
      typeVersion: 1,
      payload: { ...projectTeam(next, id), revision: entry.revision, journalRef: entry.ref },
    });
  }
  return { ...state, entries, pending, freshness };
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
  const key = deliveryKey(fact);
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
type Delta<T> = { start: number; remove: number; add: T[] };
type StoredRevision = {
  entry: Omit<OrgEntry, "org">;
  orgId: string;
  teams: Delta<OrgHierarchy["teams"][number]>;
  grants: Delta<Assignment>;
};
function applyDelta<T>(before: T[], delta: Delta<T>) {
  return before.slice(0, delta.start).concat(delta.add, before.slice(delta.start + delta.remove));
}
function arrayDelta<T>(before: T[], after: T[]): Delta<T> {
  const a = before.map((v) => canonical(v)),
    b = after.map((v) => canonical(v));
  let start = 0,
    tail = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  while (
    tail < a.length - start &&
    tail < b.length - start &&
    a[a.length - 1 - tail] === b[b.length - 1 - tail]
  )
    tail++;
  return { start, remove: a.length - start - tail, add: after.slice(start, after.length - tail) };
}
/** Store immutable deltas in the tenant database, retaining compatibility with v1 snapshot journals. */
export function orgJournalStore(openOrgStore: (tenantId: string) => EventStore): OrgStore {
  return {
    transaction(tenantId, fn) {
      const key = canonical(["org-journal-v1", tenantId]);
      return openOrgStore(tenantId).transaction(async (tx) => {
        const raw = await tx.get("checkpoint", key);
        const head: Omit<OrgJournal, "entries"> & { entries?: OrgEntry[]; count?: number } =
          raw === undefined ? { count: 0, pending: [] } : JSON.parse(raw);
        const entries: OrgEntry[] = head.entries ?? [];
        const rowKey = (revision: number) => canonical([key, revision]);
        // Rehydrate the original signed snapshots for audit readers. On disk each
        // immutable revision holds only its metadata and changed array slices.
        for (let i = 1; i <= (head.count ?? 0); i++) {
          const rawRow = await tx.get("checkpoint", rowKey(i));
          if (!rawRow) throw Error("Missing org revision");
          const row: StoredRevision = JSON.parse(rawRow);
          const prior = entries.at(-1)?.org;
          entries.push({
            ...row.entry,
            org: {
              tenantId,
              orgId: row.orgId,
              teams: applyDelta(prior?.teams ?? [], row.teams),
              grants: applyDelta(prior?.grants ?? [], row.grants),
            },
          });
        }
        return fn(
          {
            entries,
            pending: head.pending,
            freshness: head.freshness ?? {},
            lastChecks: head.lastChecks ?? {},
          },
          async (next) => {
            for (let i = head.count ?? 0; i < next.entries.length; i++) {
              const { org, ...entry } = next.entries[i]!;
              const previous = next.entries[i - 1]?.org;
              await tx.put(
                "checkpoint",
                rowKey(i + 1),
                canonical({
                  entry,
                  orgId: org.orgId,
                  teams: arrayDelta(previous?.teams ?? [], org.teams),
                  grants: arrayDelta(previous?.grants ?? [], org.grants),
                }),
              );
            }
            await tx.put(
              "checkpoint",
              key,
              canonical({
                count: next.entries.length,
                pending: next.pending,
                freshness: next.freshness ?? {},
                lastChecks: next.lastChecks ?? {},
              }),
            );
          },
        );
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
        const key = freshnessKey(userId, connectionId);
        const previous =
          state.lastChecks?.[key] ??
          state.entries.findLast(
            (e) => e.checkedAt !== undefined && e.actor === userId && e.reason === connectionId,
          )?.checkedAt;
        const current = currentOrg(last.org, state);
        const next = syncGroupGrants(current, userId, connectionId, proof, rules);
        if (
          proof.checkedAt === previous &&
          canonical(sortedGrants(current.grants)) === canonical(sortedGrants(next.grants))
        )
          return;
        if (
          previous !== undefined &&
          (proof.checkedAt < previous ||
            (proof.checkedAt === previous && rules.some((r) => proof.groups.includes(r.group))))
        )
          throw Error("Superseded group check");
        await save({
          ...recordChange(
            state,
            {
              next,
              actor: userId,
              action: "sync_groups",
              reason: connectionId,
              expectedRevision: last.revision,
            },
            now,
          ),
          lastChecks: { ...state.lastChecks, [key]: proof.checkedAt },
        });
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
              pending: state.pending.filter((p) => deliveryKey(p) !== deliveryKey(fact)),
            });
          }),
        );
      }
    },
  };
}
