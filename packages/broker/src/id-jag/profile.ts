import { type JSONWebKeySet, jwtVerify } from "jose";
import type { ReplayCache } from "../client-auth.ts";
import { keyResolver } from "../keys.ts";
import { parseScope } from "../oauth.ts";
import { err, ok, type Result } from "../result.ts";

export const ID_JAG_REVISION = "draft-ietf-oauth-identity-assertion-authz-grant-06";
export const ID_JAG_TYPE = "urn:ietf:params:oauth:token-type:id-jag";
export const JWT_BEARER_GRANT = "urn:ietf:params:oauth:grant-type:jwt-bearer";

export function insist(condition: unknown): asserts condition {
  if (!condition) throw new Error("Delegated access denied");
}

export function scopes(value: unknown): string[] {
  const parsed = typeof value === "string" && parseScope(value);
  insist(parsed && parsed.length > 0);
  return parsed.sort();
}

export function subset(actual: readonly string[], allowed: readonly string[]): boolean {
  return actual.every((s) => allowed.includes(s));
}

function single(value: unknown, expected: string) {
  return (
    value === expected || (Array.isArray(value) && value.length === 1 && value[0] === expected)
  );
}

export interface TokenBinding {
  issuer: string;
  audience: string;
  subject: string;
  keys: JSONWebKeySet;
}

/** Tenant-specific issuers and stable OIDC subjects only. No discovery from token claims. */
export async function verifyBound(
  jwt: string,
  binding: TokenBinding,
  type: "identity" | "oauth-id-jag+jwt" | "at+jwt",
  now: number,
) {
  insist(
    [binding.issuer, binding.audience, binding.subject].every(
      (value) => typeof value === "string" && value.length > 0,
    ),
  );
  const { payload, protectedHeader } = await jwtVerify(jwt, keyResolver({ jwks: binding.keys }), {
    algorithms: ["RS256", "EdDSA", "Ed25519", "ES256"],
    issuer: binding.issuer,
    audience: binding.audience,
    subject: binding.subject,
    currentDate: new Date(now * 1000),
    requiredClaims: ["iat", "exp"],
  });
  const { iat, exp } = payload;
  insist(
    single(payload.aud, binding.audience) &&
      typeof iat === "number" &&
      typeof exp === "number" &&
      Number.isSafeInteger(iat) &&
      Number.isSafeInteger(exp) &&
      iat <= now &&
      exp > now &&
      (type === "identity" || exp - iat <= 300),
  );
  insist(
    type === "identity"
      ? protectedHeader.typ === undefined || protectedHeader.typ === "JWT"
      : protectedHeader.typ === type,
  );
  // This scope-only, bearer profile does not implement actor chains, sender
  // constraints, shared-issuer tenant mappings or rich authorization requests.
  insist(
    ["act", "cnf", "authorization_details", "tenant", "aud_tenant", "aud_sub", "sub_id"].every(
      (claim) => !(claim in payload),
    ),
  );
  return { payload, exp };
}

export interface GrantBinding extends TokenBinding {
  /** From successful resource-AS client authentication. */
  clientId: string;
  resource: string;
  allowedScopes: readonly string[];
}

/** Used independently by broker and resource AS, each with its own atomic replay store. */
export async function consumeIdJag(
  jwt: string,
  binding: GrantBinding,
  replay: ReplayCache,
  clock: () => number,
): Promise<Result<{ scopes: string[]; expiresAt: number }, "invalid_grant">> {
  try {
    const { payload, exp } = await verifyBound(jwt, binding, "oauth-id-jag+jwt", clock());
    const granted = scopes(payload.scope);
    const now = clock();
    insist(
      exp > now &&
        typeof binding.clientId === "string" &&
        binding.clientId.length > 0 &&
        typeof binding.resource === "string" &&
        binding.resource.length > 0 &&
        payload.client_id === binding.clientId &&
        single(payload.resource, binding.resource) &&
        subset(granted, binding.allowedScopes) &&
        typeof payload.jti === "string" &&
        payload.jti.trim().length > 0 &&
        payload.jti.length <= 256,
    );
    insist(replay.claim(JSON.stringify(["id-jag", binding.issuer, payload.jti]), exp, now));
    return ok({ scopes: granted, expiresAt: exp });
  } catch {
    return err("invalid_grant");
  }
}
