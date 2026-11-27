import { createHash, randomBytes, randomUUID } from "node:crypto";
import { validRunId } from "@agentrail/context";
import type { EventStore } from "@agentrail/store";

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
const digest = (token: string) =>
  `factory-mcp:session:${createHash("sha256").update(token).digest("hex")}`;

/** Issuance is a coordinator operation. Only the returned bearer leaves this function. */
export function factorySessions(store: EventStore, now = Date.now) {
  async function issue(grant: SessionGrant, parentToken?: string) {
    const session: Session = {
      runId: grant.runId,
      scopes: [...new Set(grant.scopes)],
      expiresAt: grant.expiresAt,
      worker: `mcp-${randomUUID()}`,
    };
    return store.transaction(async (tx) => {
      if (
        !validRunId(session.runId) ||
        !session.scopes.every((scope) => TOOLS.includes(scope)) ||
        !Number.isSafeInteger(session.expiresAt) ||
        session.expiresAt <= now()
      )
        throw new RangeError("Invalid Factory MCP session grant");
      if (parentToken !== undefined) {
        const raw = await tx.get(bucket, digest(parentToken));
        const parent: Session | undefined = raw ? JSON.parse(raw) : undefined;
        if (
          !parent ||
          parent.runId !== session.runId ||
          session.expiresAt >= parent.expiresAt ||
          session.scopes.length >= parent.scopes.length ||
          session.scopes.some((scope) => !parent.scopes.includes(scope))
        )
          throw new RangeError("Child grant exceeds parent session");
      }
      const token = randomBytes(32).toString("base64url");
      await tx.put(bucket, digest(token), JSON.stringify(session));
      return token;
    });
  }
  return {
    issue: (grant: SessionGrant) => issue(grant),
    child: async (parentToken: string, grant: SessionGrant) => {
      if (!parentToken) throw new RangeError("Missing parent session");
      return issue(grant, parentToken);
    },
    async authenticate(token: string): Promise<Session | undefined> {
      if (!/^[A-Za-z0-9_-]{43}$/.test(token)) return;
      const raw = await store.transaction((tx) => tx.get(bucket, digest(token)));
      if (!raw) return;
      const session: Session = JSON.parse(raw);
      if (session.expiresAt > now()) return session;
    },
  };
}
