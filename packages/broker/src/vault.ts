import type { Secret } from "./secret.ts";
import type { IssuanceJournal } from "./upstream.ts";

/** A connection is identified the way the plan says (§5.6): issuer, subject, resource. */
export interface GrantKey {
  /** The upstream authorization server. */
  readonly issuer: string;
  /** Who granted access: `bot:<team>` or `user:<id>`. */
  readonly subject: string;
  /** The upstream MCP server's canonical URI. */
  readonly resource: string;
}

export interface Grant {
  /** UTC time of consent, absent on grants stored by older brokers. */
  readonly connectedAt?: string;
  readonly refreshToken: Secret;
  /** The scopes the grant was consented for. A refresh can narrow, never widen. */
  readonly scopes: readonly string[];
}

/**
 * Where refresh tokens live. They are written when a connection is made and
 * read only by the broker's refresh path. Nothing else gets a handle to this.
 * Async because real backends are: the OS keychain, an age file or a KMS.
 */
export interface GrantVault {
  readonly journal?: IssuanceJournal;
  get(key: GrantKey): Promise<Grant | undefined>;
  put(key: GrantKey, grant: Grant): Promise<void>;
  delete(key: GrantKey): Promise<void>;
}

export function grantId(key: GrantKey): string {
  return JSON.stringify([key.issuer, key.subject, key.resource]);
}

export function createMemoryVault(): GrantVault {
  const grants = new Map<string, Grant>();
  return {
    async get(key) {
      return grants.get(grantId(key));
    },
    async put(key, grant) {
      grants.set(grantId(key), grant);
    },
    async delete(key) {
      grants.delete(grantId(key));
    },
  };
}
