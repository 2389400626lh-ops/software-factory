import { createHash, randomBytes } from "node:crypto";
import type { DirectoryFact, DirectorySnapshot } from "./domain.ts";
import {
  type HostedIdentity,
  identityPrincipal,
  type SsoIdentity,
  sameIdentity,
} from "./identity.ts";

export const SSO_MAX_STALENESS_MS = 15 * 60_000;
export type SsoProof = {
  identity: SsoIdentity;
  groups: string[];
  expiresAt: number;
  checkedAt: number;
};
export type LoginSession = {
  tenantId: string;
  teamId: string;
  userId: string;
  sessionId: string;
  epoch: number;
};
export type LoginContext = {
  tenantId: string;
  teamId: string;
  connectionId: string;
  browserId: string;
  link?: LoginSession;
};
export type LoginResult = { context: LoginContext; proof: SsoProof };
export const token = () => randomBytes(32).toString("base64url");
export function requireSso(value: unknown): asserts value {
  if (!value) throw new Error("Invalid SSO transaction");
}

// Each configured connection owns a store. A process restart invalidates pending logins.
const CAPACITY = 4096;
export function startLimiter(now = Date.now, limit = 32) {
  const counters = new Map<string, { count: number; until: number }>();
  return (key: string) => {
    const time = now();
    const row = counters.get(key);
    if (row && row.until > time) return ++row.count <= limit;
    counters.delete(key);
    if (counters.size >= CAPACITY) counters.delete(counters.keys().next().value!);
    counters.set(key, { count: 1, until: time + 60_000 });
    return true;
  };
}
export class SsoStartLimit extends Error {}
export function transactions<T extends { context: LoginContext }>(now: () => number) {
  const allowed = startLimiter(now);
  const pending = new Map<string, { value: T; until: number }>();
  return {
    put(value: T) {
      if (!allowed(value.context.browserId))
        throw new SsoStartLimit("Browser start limit exceeded");
      if (pending.size >= CAPACITY) pending.delete(pending.keys().next().value!);
      const key = `_${token()}`;
      pending.set(key, { value, until: now() + 300_000 });
      return key;
    },
    consume(key: string, browserId: string) {
      const row = pending.get(key);
      requireSso(row && row.until > now() && row.value.context.browserId === browserId);
      pending.delete(key);
      return row.value;
    },
  };
}
export type HostedBindingFact = {
  type: "directory.identity_bound";
  typeVersion: 1;
  payload: { id: string; identity: HostedIdentity; provedBy: "admin" | "oidc" | "saml" };
};
export type MergeFact = {
  type: "directory.users_merged";
  typeVersion: 1;
  payload: { from: string; into: string; identity: HostedIdentity };
};
export function boundUser(snapshot: DirectorySnapshot, identity: HostedIdentity) {
  return snapshot.bindings.find((b) => !b.until && sameIdentity(b.identity, identity))?.id;
}
function authenticated(snapshot: DirectorySnapshot, result: LoginResult, now: number) {
  const { proof, context } = result;
  requireSso(
    now >= proof.checkedAt &&
      now < Math.min(proof.expiresAt, proof.checkedAt + SSO_MAX_STALENESS_MS),
  );
  const identity = { ...proof.identity, connectionId: context.connectionId };
  const id = boundUser(snapshot, identity);
  if (id) requireSso(snapshot.users.some((u) => u.id === id && u.status === "active"));
  return { identity, id };
}
const bind = (id: string, identity: SsoIdentity & { connectionId: string }): HostedBindingFact => ({
  type: "directory.identity_bound",
  typeVersion: 1,
  payload: { id, identity, provedBy: identity.kind },
});

// Older stored projections gave a generated JIT user a permanent viewer role.
// Fail closed until their next verified login or explicit local role assignment.
export function jitGrant(snapshot: DirectorySnapshot, id: string) {
  if (snapshot.jitGrants && Object.hasOwn(snapshot.jitGrants, id)) return snapshot.jitGrants[id];
  if (
    /^sso\.[a-f0-9]{48}$/.test(id) &&
    snapshot.users.some((u) => u.id === id && u.roles.length === 1 && u.roles[0] === "viewer") &&
    snapshot.bindings.some(
      (b) => b.id === id && (b.identity.kind === "saml" || b.identity.kind === "oidc"),
    )
  )
    return { checkedAt: 0, expiresAt: 0 };
}

// Run these decisions while holding the team's directory write transaction.
export function provisionSso(
  snapshot: DirectorySnapshot,
  result: LoginResult,
  now: number,
  admit: (proof: SsoProof) => boolean,
): { id: string; facts: DirectoryFact[] } {
  requireSso(!result.context.link && admit(result.proof));
  const { identity, id } = authenticated(snapshot, result, now);
  if (id && !jitGrant(snapshot, id)) return { id, facts: [] };
  const { checkedAt, expiresAt } = result.proof;
  const subject = JSON.stringify([result.context.tenantId, identityPrincipal(identity).id]);
  const userId = id ?? `sso.${createHash("sha256").update(subject).digest("hex").slice(0, 48)}`;
  requireSso(id || !snapshot.users.some((u) => u.id === userId));
  return {
    id: userId,
    facts: [
      {
        type: "directory.sso_provisioned",
        typeVersion: 1,
        payload: { id: userId, identity, grant: { checkedAt, expiresAt } },
      },
    ],
  };
}
export function linkSsoIdentity(
  snapshot: DirectorySnapshot,
  result: LoginResult,
  session: LoginSession,
  now: number,
) {
  const { link, tenantId, teamId } = result.context;
  requireSso(
    link &&
      tenantId === session.tenantId &&
      teamId === session.teamId &&
      link.tenantId === tenantId &&
      link.teamId === teamId &&
      link.userId === session.userId &&
      link.sessionId === session.sessionId &&
      link.epoch === session.epoch &&
      session.epoch === (snapshot.sessionEpochs?.[session.userId] ?? 0),
  );
  requireSso(snapshot.users.some((u) => u.id === session.userId && u.status === "active"));
  const { identity, id } = authenticated(snapshot, result, now);
  requireSso(!id);
  return bind(session.userId, identity);
}

export type SsoGrantWindow = { checkedAt: number; expiresAt: number };
export function freshGrant(grant: SsoGrantWindow, now: number) {
  return (
    now >= grant.checkedAt &&
    now < Math.min(grant.expiresAt, grant.checkedAt + SSO_MAX_STALENESS_MS)
  );
}

// Evidence originates in the same link ceremony as a normal link. The administrator
// independently authenticates when approving the merge. Bindings and session epochs
// change together when the resulting fact is applied.
export function mergeSsoUsers(
  snapshot: DirectorySnapshot,
  result: LoginResult,
  session: LoginSession,
  now: number,
  adminId: string,
): MergeFact {
  const { id, identity } = authenticated(snapshot, result, now);
  requireSso(
    id &&
      id !== session.userId &&
      id !== snapshot.owner &&
      snapshot.users.some(
        (u) => u.id === adminId && u.status === "active" && u.roles.includes("admin"),
      ),
  );
  const withoutSource = { ...snapshot, bindings: snapshot.bindings.filter((b) => b.id !== id) };
  linkSsoIdentity(withoutSource, result, session, now);
  return {
    type: "directory.users_merged",
    typeVersion: 1,
    payload: { from: id, into: session.userId, identity },
  };
}
