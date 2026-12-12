import { createHash, randomBytes, randomUUID } from "node:crypto";
import { validRunId } from "@agentrail/context";
import type { EventStore, StoreTransaction } from "@agentrail/store";
import { isTerminal, type RunView, runStream } from "@agentrail/workflow";

export const DEFAULT_TOOLS = [
  "work.get",
  "work.claim",
  "progress",
  "submit",
  "ask",
  "propose_action",
  "resources.request",
  "tools.describe",
  "tools.call",
  "context.search",
  "context.get",
  "context.pack",
  "context.record",
  "paths.reserve",
  "paths.release",
  "blackboard.read",
  "blackboard.append",
] as const;
// Cross-run communication requires explicit grants on both sides.
export const TOOLS = [
  ...DEFAULT_TOOLS,
  "peer.list",
  "peer.ask",
  "peer.inbox",
  "peer.reply",
] as const;
export type Scope = (typeof TOOLS)[number];
export type SessionPeer = { transport: "https" | "tailnet"; key: string };
export type SessionGrant = {
  peer?: SessionPeer;
  runId: string;
  scopes: readonly Scope[];
  expiresAt: number;
};
export type Session = SessionGrant & { worker: string; holdsRun?: true };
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

// Read the same per-stream projection as engine.view, in the grant's transaction.
async function runView(tx: StoreTransaction, runId: string): Promise<RunView | null> {
  const raw = await tx.get("projection", JSON.stringify(["run", runStream(runId)]));
  return raw === undefined ? null : JSON.parse(raw);
}

function holder(entries: Registry, runId: string, time: number): string | undefined {
  return Object.values(entries).find(
    (s) => s.holdsRun && s.scopes.includes("work.claim") && s.runId === runId && s.expiresAt > time,
  )?.worker;
}

/** Issuance is a coordinator operation. Only the returned bearer leaves this function. */
export function factorySessions(
  store: EventStore,
  now = Date.now,
  mismatch?: (view: RunView) => Promise<string | undefined>,
) {
  async function issueIn(
    tx: StoreTransaction,
    entries: Registry,
    grant: SessionGrant,
    options: { parentToken?: string; holdsRun?: true } = {},
  ) {
    const session: Entry = {
      ...(grant.peer && { peer: grant.peer }),
      runId: grant.runId,
      scopes: [...new Set(grant.scopes)],
      expiresAt: grant.expiresAt,
      worker: `mcp-${randomUUID()}`,
      ...(options.holdsRun && { holdsRun: true }),
    };
    const time = now();
    if (
      !validRunId(session.runId) ||
      !session.scopes.every((scope) => TOOLS.includes(scope)) ||
      !Number.isSafeInteger(session.expiresAt) ||
      session.expiresAt <= time
    )
      throw new RangeError("Invalid Factory MCP session grant");
    prune(entries, time);
    if (options.parentToken !== undefined) {
      const key = digest(options.parentToken);
      const parent: Entry | undefined = entries[key] ?? (await legacy(tx, key));
      if (
        !parent ||
        parent.runId !== session.runId ||
        session.expiresAt >= parent.expiresAt ||
        session.scopes.length >= parent.scopes.length ||
        session.scopes.some((scope) => !parent.scopes.includes(scope))
      )
        throw new RangeError("Child grant exceeds parent session");
      if (
        session.peer &&
        (session.peer.key !== parent.peer?.key || session.peer.transport !== parent.peer.transport)
      )
        throw new RangeError("Child peer exceeds parent session");
      if (parent.peer) session.peer = parent.peer;
      session.ancestors = [...(parent.ancestors ?? []), key];
    }
    const token = randomBytes(32).toString("base64url");
    entries[digest(token)] = session;
    await tx.put(bucket, registryKey, JSON.stringify(entries));
    return token;
  }
  async function heldIn(tx: StoreTransaction, runId: string) {
    const worker = holder(await registry(tx), runId, now());
    if (!worker) return;
    const run = await runView(tx, runId);
    if (run && !isTerminal(run) && !(await mismatch?.(run))) return worker;
  }
  async function forWorker(worker: string, tx: StoreTransaction) {
    const entry = Object.values(await registry(tx)).find(
      (s) => s.worker === worker && s.expiresAt > now(),
    );
    if (entry && !isTerminal(await runView(tx, entry.runId))) return entry;
  }
  async function revoke(
    token: string,
    onRemoved?: (sessions: readonly Session[]) => Promise<void>,
  ) {
    if (!bearer.test(token)) return false;
    const removed = await store.transaction(async (tx) => {
      const key = digest(token),
        entries = await registry(tx);
      const root = entries[key] ?? (await legacy(tx, key));
      if (!root) return;
      const removed: Session[] = [root];
      if (!entries[key]) await tx.put(bucket, legacyPrefix + key, "");
      delete entries[key];
      for (const [id, s] of Object.entries(entries))
        if (s.ancestors?.includes(key)) {
          removed.push(s);
          delete entries[id];
        }
      await tx.put(bucket, registryKey, JSON.stringify(entries));
      return removed;
    });
    if (!removed) return false;
    await onRemoved?.(removed);
    return true;
  }
  return {
    issue: (grant: SessionGrant) =>
      store.transaction(async (tx) => issueIn(tx, await registry(tx), grant)),
    child: async (parentToken: string, grant: SessionGrant) => {
      if (!bearer.test(parentToken)) throw new RangeError("Invalid parent session");
      return store.transaction(async (tx) =>
        issueIn(tx, await registry(tx), grant, { parentToken }),
      );
    },
    /** The owner's external client reserves all ready attempts of its run. Gateway and child
     * credentials keep their own identities without displacing or inheriting that reservation. */
    issueHeld: (grant: SessionGrant) =>
      store.transaction(async (tx) => {
        const run = await runView(tx, grant.runId);
        if (!run || isTerminal(run)) return { ok: false, error: "unknown_run" } as const;
        const entries = await registry(tx);
        const hold = grant.scopes.includes("work.claim");
        if (hold) {
          const message = mismatch ? await mismatch(run) : "Worker eligibility is unavailable.";
          if (message) return { ok: false, error: "ineligible", message } as const;
        }
        if (hold && holder(entries, grant.runId, now()))
          return { ok: false, error: "already_held" } as const;
        const token = await issueIn(tx, entries, grant, hold ? { holdsRun: true } : {});
        return { ok: true, token } as const;
      }),
    /** Pass the caller's transaction for a hold check during lease admission. */
    heldFor: (runId: string, tx?: StoreTransaction) =>
      tx ? heldIn(tx, runId) : store.transaction((reader) => heldIn(reader, runId)),
    async authenticate(token: string): Promise<Session | undefined> {
      if (!bearer.test(token)) return;
      return store.transaction(async (tx) => {
        const key = digest(token);
        const session = (await registry(tx))[key] ?? (await legacy(tx, key));
        if (!session || session.expiresAt <= now()) return;
        const run = await runView(tx, session.runId);
        if (!isTerminal(run)) return session;
      });
    },
    prune: () =>
      store.transaction(async (tx) => {
        const entries = await registry(tx);
        const removed = prune(entries, now());
        if (removed) await tx.put(bucket, registryKey, JSON.stringify(entries));
        return removed;
      }),
    revoke,
    forWorker: (worker: string, tx?: StoreTransaction) =>
      tx ? forWorker(worker, tx) : store.transaction((reader) => forWorker(worker, reader)),
    invalidateRemote: () =>
      store.transaction(async (tx) => {
        const entries = await registry(tx);
        const removed = Object.values(entries).filter((s) => s.peer);
        for (const [id, s] of Object.entries(entries)) if (s.peer) delete entries[id];
        await tx.put(bucket, registryKey, JSON.stringify(entries));
        return removed;
      }),
  };
}
