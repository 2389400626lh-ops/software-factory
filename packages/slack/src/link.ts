/**
 * One-time link codes for `/factory link` (ADR-0015, "Binding identities").
 *
 * 1. In Slack, `/factory link` issues a code for the Slack identity that ran it (10 minutes,
 *    single use), shown only to that person.
 * 2. They enter it in the coordinator's web UI over the tailnet, where WhoIs already proves who
 *    they are. The web side (P2-31) calls `redeem` and binds the identity it returns to the
 *    signed-in directory user, recorded with `provedBy: "link"`.
 *
 * The code proves control of the Slack identity; the web session proves the directory user.
 * Codes are kept only as SHA-256 digests, so reading the store reveals no live code. Issuing a
 * new code for an identity revokes its previous one. Redeeming consumes the code whether or not it
 * has expired. Rate-limiting failed redemptions belongs to the web route that calls `redeem`.
 */
import { createHash, randomBytes } from "node:crypto";
import type { SlackIdentity } from "@agentrail/contracts";

export const LINK_CODE_TTL_MS = 10 * 60_000;

export type SlackLinkLabels = { user?: string; workspace?: string };

export interface LinkCodes {
  /** A fresh code for `identity`, revoking the identity's earlier one. */
  issue(
    identity: SlackIdentity,
    now: number,
    labels?: SlackLinkLabels,
  ): { code: string; expiresAt: number };
  /** The identity a live code was issued for. Consumes the code. */
  redeem(code: string, now: number): SlackIdentity | undefined;
}

// Crockford base32, without I, L, O and U, so a code read aloud or retyped is unambiguous.
const ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
const LENGTH = 10; // 50 bits.

/** Uppercase, dashes and spaces removed, and the letters people confuse mapped as Crockford does. */
export function normalizeLinkCode(code: string): string {
  return code.toUpperCase().replace(/[\s-]/g, "").replace(/[IL]/g, "1").replace(/O/g, "0");
}

export function linkCodeDigest(code: string) {
  return createHash("sha256")
    .update(`agentrail.slack.link:${normalizeLinkCode(code)}`)
    .digest("hex");
}

export function generateLinkCode(bytes: (n: number) => Uint8Array = randomBytes): string {
  const random = bytes(LENGTH);
  let code = "";
  for (let i = 0; i < LENGTH; i++) code += ALPHABET[(random[i] ?? 0) & 31];
  return `${code.slice(0, 5)}-${code.slice(5)}`;
}

export function memoryLinkCodes(
  options: {
    ttlMs?: number;
    maxOutstanding?: number;
    randomBytes?: (n: number) => Uint8Array;
  } = {},
): LinkCodes {
  const ttlMs = options.ttlMs ?? LINK_CODE_TTL_MS;
  const maxOutstanding = options.maxOutstanding ?? 10_000;
  const bytes = options.randomBytes ?? ((n: number) => new Uint8Array(randomBytes(n)));
  const byDigest = new Map<string, { identity: SlackIdentity; expiresAt: number }>();
  const byIdentity = new Map<string, string>();
  const identityKey = (i: SlackIdentity) => `${i.team}/${i.user}`;

  function prune(now: number) {
    for (const [key, entry] of byDigest)
      if (entry.expiresAt <= now) {
        byDigest.delete(key);
        byIdentity.delete(identityKey(entry.identity));
      }
  }

  return {
    issue(identity, now) {
      prune(now);
      const previous = byIdentity.get(identityKey(identity));
      if (previous) byDigest.delete(previous);
      if (byDigest.size >= maxOutstanding) throw Error("Too many outstanding link codes");
      const code = generateLinkCode(bytes);
      const expiresAt = now + ttlMs;
      const key = linkCodeDigest(code);
      byDigest.set(key, {
        identity: { kind: "slack", team: identity.team, user: identity.user },
        expiresAt,
      });
      byIdentity.set(identityKey(identity), key);
      return { code, expiresAt };
    },
    redeem(code, now) {
      const normalized = normalizeLinkCode(code);
      if (normalized.length !== LENGTH) return undefined;
      const key = linkCodeDigest(normalized);
      const entry = byDigest.get(key);
      if (!entry) return undefined;
      byDigest.delete(key);
      byIdentity.delete(identityKey(entry.identity));
      return entry.expiresAt > now ? entry.identity : undefined;
    },
  };
}
