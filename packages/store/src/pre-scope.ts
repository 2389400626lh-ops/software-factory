import { createHash } from "node:crypto";
import type pg from "pg";
import { type TeamScope, validatedScope } from "./tenant-store.ts";

const kinds = [
  "session",
  "device_key",
  "relay_endpoint",
  "sso_connection",
  "enrollment_token",
] as const;
export type CredentialKind = (typeof kinds)[number];
export type ScopeHit = TeamScope & { kind: CredentialKind; active: boolean };

/** Both issuance and lookup use this domain separation. Inputs are opaque random credentials
 * (or device fingerprints), never user identifiers. */
export function credentialDigest(kind: CredentialKind, credential: string) {
  if (!kinds.includes(kind) || typeof credential !== "string" || credential.length < 16)
    throw new Error("invalid routing credential");
  return createHash("sha256").update(kind).update("\0").update(credential).digest("hex");
}

export class PreScopeLookup {
  readonly #pool: pg.Pool;
  constructor(lookupPool: pg.Pool) {
    this.#pool = lookupPool;
  }
  async resolve(kind: CredentialKind, digest: string): Promise<ScopeHit | undefined> {
    if (!kinds.includes(kind) || typeof digest !== "string" || !/^[0-9a-f]{64}$/.test(digest))
      throw new Error("invalid credential digest");
    const { rows } = await this.#pool.query(
      'SELECT tenant_id AS "tenantId", team_id AS "teamId", kind, active FROM sf_routing.resolve($1,$2)',
      [kind, digest],
    );
    const row = rows[0];
    if (!row) return undefined;
    return { ...validatedScope(row), kind, active: row.active };
  }
}
