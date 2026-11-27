import { createHash, randomBytes, randomUUID } from "node:crypto";
import { validRunId } from "@agentrail/context";
import type { EventStore, StoreTransaction } from "@agentrail/store";

export const TOOLS = [
  "work.get",
  "work.claim",
  "progress",
  "submit",
  "context.search",
  "context.get",
  "context.pack",
  "context.record",
  "paths.reserve",
  "paths.release",
  "blackboard.read",
  "blackboard.append",
] as const;
export type Scope = (typeof TOOLS)[number];
export type SessionGrant = { runId: string; scopes: readonly Scope[]; expiresAt: number };
export type Session = SessionGrant & { worker: string };
const bucket = "authority";
const registryKey = "factory-mcp:sessions";
const legacyPrefix = "factory-mcp:session:";
const digest = (token: string) => createHash("sha256").update(token).digest("hex");
const bearer = /^[A-Za-z0-9_-]{43}$/;
type Entry = Session & { ancestors?: string[] };
type Registry = Record<string, Entry>;

// A single authority row can shed expired entries on every issue. StoreTransaction has
// no delete operation for authority rows. Unlike projections, this bucket stays local.
async function registry(tx: StoreTransaction): Promise<Registry> {
  const raw = await tx.get(bucket, registryKey);
  if (raw) return JSON.parse(raw);
  const entries: Registry = {};
  // SQL stores can enumerate the former per-digest rows. Move them once, in the same
  // transaction as retiring their old values, so neither expiry nor revoke can resurrect one.
  for (const row of (await tx.entries?.(bucket)) ?? []) {
    if (row.key.startsWith(legacyPrefix) && row.value) {
      entries[row.key.slice(legacyPrefix.length)] = JSON.parse(row.value);
      await tx.put(bucket, row.key, "");
    }
  }
  await tx.put(bucket, registryKey, JSON.stringify(entries));
  return entries;
}

function prune(entries: Registry, time: number): number {
  let removed = 0;
  for (const [key, session] of Object.entries(entries)) {
    if (session.expiresAt > time) continue;
    delete entries[key];
    removed++;
  }
  return removed;
}

/** Non-enumerable stores can still look up a pre-registry grant by its digest. */
async function legacy(tx: StoreTransaction, key: string): Promise<Session | undefined> {
  const raw = await tx.get(bucket, `${legacyPrefix}${key}`);
  return raw ? JSON.parse(raw) : undefined;
}

/** Issuance is a coordinator operation. Only the returned bearer leaves this function. */
export function factorySessions(store: EventStore, now = Date.now) {
  async function issue(grant: SessionGrant, parentToken?: string) {
    const session: Entry = {
      runId: grant.runId,
      scopes: [...new Set(grant.scopes)],
      expiresAt: grant.expiresAt,
      worker: `mcp-${randomUUID()}`,
    };
    return store.transaction(async (tx) => {
      const time = now();
      if (
        !validRunId(session.runId) ||
        !session.scopes.every((scope) => TOOLS.includes(scope)) ||
        !Number.isSafeInteger(session.expiresAt) ||
        session.expiresAt <= time
      )
        throw new RangeError("Invalid Factory MCP session grant");
      const entries = await registry(tx);
      prune(entries, time);
      if (parentToken !== undefined) {
        const key = digest(parentToken);
        const parent: Entry | undefined = entries[key] ?? (await legacy(tx, key));
        if (
          !parent ||
          parent.runId !== session.runId ||
          session.expiresAt >= parent.expiresAt ||
          session.scopes.length >= parent.scopes.length ||
          session.scopes.some((scope) => !parent.scopes.includes(scope))
        )
          throw new RangeError("Child grant exceeds parent session");
        session.ancestors = [...(parent.ancestors ?? []), key];
      }
      const token = randomBytes(32).toString("base64url");
      entries[digest(token)] = session;
      await tx.put(bucket, registryKey, JSON.stringify(entries));
      return token;
    });
  }
  return {
    issue: (grant: SessionGrant) => issue(grant),
    child: async (parentToken: string, grant: SessionGrant) => {
      if (!bearer.test(parentToken)) throw new RangeError("Invalid parent session");
      return issue(grant, parentToken);
    },
    async authenticate(token: string): Promise<Session | undefined> {
      if (!bearer.test(token)) return;
      return store.transaction(async (tx) => {
        const key = digest(token);
        const session = (await registry(tx))[key] ?? (await legacy(tx, key));
        if (session && session.expiresAt > now()) return session;
      });
    },
    prune: () =>
      store.transaction(async (tx) => {
        const entries = await registry(tx);
        const removed = prune(entries, now());
        if (removed) await tx.put(bucket, registryKey, JSON.stringify(entries));
        return removed;
      }),
    async revoke(token: string) {
      if (!bearer.test(token)) return false;
      return store.transaction(async (tx) => {
        const key = digest(token);
        const entries = await registry(tx);
        if (!entries[key]) {
          if (!(await legacy(tx, key))) return false;
          // Retire a pre-registry row without retaining its grant.
          await tx.put(bucket, `${legacyPrefix}${key}`, "");
        }
        delete entries[key];
        for (const [id, entry] of Object.entries(entries))
          if (entry.ancestors?.includes(key)) delete entries[id];
        await tx.put(bucket, registryKey, JSON.stringify(entries));
        return true;
      });
    },
  };
}
