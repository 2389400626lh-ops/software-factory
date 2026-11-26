import { errors, type JWTPayload, jwtVerify, SignJWT } from "jose";
import { type KeyResolver, SIGNING_ALG, type SigningKey } from "./keys.ts";
import { CLIENT_ASSERTION_TYPE, type OAuthError, oauthError, single } from "./oauth.ts";
import { err, ok, type Result } from "./result.ts";

/**
 * `private_key_jwt` client authentication (RFC 7523 §2.2, OIDC Core §9).
 *
 * The broker uses it in both directions: to authenticate the gateway that asks
 * for a token exchange, and to authenticate itself to an upstream
 * authorization server. No shared secret is ever configured.
 */
export interface ClientRecord {
  readonly clientId: string;
  readonly keys: KeyResolver;
}

/** Remembers `jti` values until they expire, so an assertion works exactly once. */
export interface ReplayCache {
  /** Returns false when the id was already seen and is still unexpired. */
  claim(id: string, expiresAt: number, now: number): boolean;
}

export function createReplayCache(maxEntries = 100_000): ReplayCache {
  const seen = new Map<string, number>();
  return {
    claim(id, expiresAt, now) {
      const previous = seen.get(id);
      if (previous !== undefined && previous > now) return false;
      if (seen.size >= maxEntries) {
        for (const [key, expiry] of seen) if (expiry <= now) seen.delete(key);
        // Still full of live entries: fail closed rather than forget one.
        if (seen.size >= maxEntries) return false;
      }
      seen.set(id, expiresAt);
      return true;
    },
  };
}

export interface ClientAuthOptions {
  readonly clients: ReadonlyMap<string, ClientRecord>;
  /** Values the assertion's `aud` may carry: this server's issuer or token endpoint. */
  readonly audiences: readonly string[];
  readonly replay: ReplayCache;
  /** Epoch seconds. */
  readonly now: number;
  /** Longest lifetime an assertion may still have ahead of it. Defaults to 300 s. */
  readonly maxLifetimeSeconds?: number;
  /** Clock skew allowance for `nbf`/`exp`. Defaults to 5 s. */
  readonly clockToleranceSeconds?: number;
}

export async function authenticateClient(
  form: URLSearchParams,
  options: ClientAuthOptions,
): Promise<Result<ClientRecord, OAuthError>> {
  if (form.has("client_secret")) {
    return err(oauthError("invalid_client", "client_secret is not an accepted method"));
  }
  const type = single(form, "client_assertion_type");
  const assertion = single(form, "client_assertion");
  const clientIdParam = single(form, "client_id");
  if (!type.ok || !assertion.ok || !clientIdParam.ok) {
    return err(oauthError("invalid_request", "repeated client authentication parameter"));
  }
  if (assertion.value === undefined) {
    return err(oauthError("invalid_client", "no client_assertion"));
  }
  if (type.value !== CLIENT_ASSERTION_TYPE) {
    return err(oauthError("invalid_client", "unsupported client_assertion_type"));
  }

  // Pick the client from the unverified claim, then verify with that client's keys.
  const claimed = unverifiedIssuer(assertion.value);
  if (claimed === undefined) return err(oauthError("invalid_client", "assertion is not a JWT"));
  if (clientIdParam.value !== undefined && clientIdParam.value !== claimed) {
    return err(oauthError("invalid_client", "client_id does not match the assertion"));
  }
  const client = options.clients.get(claimed);
  if (client === undefined) return err(oauthError("invalid_client", "unknown client"));

  let payload: JWTPayload;
  try {
    const verified = await jwtVerify(assertion.value, client.keys, {
      algorithms: [SIGNING_ALG],
      issuer: client.clientId,
      subject: client.clientId,
      audience: [...options.audiences],
      currentDate: new Date(options.now * 1000),
      clockTolerance: options.clockToleranceSeconds ?? 5,
      requiredClaims: ["iss", "sub", "aud", "exp", "jti"],
    });
    payload = verified.payload;
  } catch (cause) {
    const detail = cause instanceof errors.JOSEError ? cause.code : "verification failed";
    return err(oauthError("invalid_client", `client assertion rejected: ${detail}`));
  }
  const exp = payload.exp as number;
  if (exp - options.now > (options.maxLifetimeSeconds ?? 300) + 5) {
    return err(oauthError("invalid_client", "client assertion lives too long"));
  }
  const jti = payload.jti;
  if (typeof jti !== "string" || jti.length === 0 || jti.length > 256) {
    return err(oauthError("invalid_client", "client assertion has no usable jti"));
  }
  if (
    !options.replay.claim(JSON.stringify(["client", client.clientId, jti]), exp + 5, options.now)
  ) {
    return err(oauthError("invalid_client", "client assertion replayed"));
  }
  return ok(client);
}

function unverifiedIssuer(jwt: string): string | undefined {
  const parts = jwt.split(".");
  if (parts.length !== 3 || parts[1] === undefined) return undefined;
  try {
    const json: unknown = JSON.parse(new TextDecoder().decode(base64UrlDecode(parts[1])));
    if (typeof json !== "object" || json === null) return undefined;
    const iss = (json as Record<string, unknown>).iss;
    return typeof iss === "string" ? iss : undefined;
  } catch {
    return undefined;
  }
}

function base64UrlDecode(input: string): Uint8Array {
  if (!/^[A-Za-z0-9_-]*$/.test(input)) throw new TypeError("not base64url");
  const binary = atob(input.replaceAll("-", "+").replaceAll("_", "/"));
  return Uint8Array.from(binary, (char) => char.charCodeAt(0));
}

export interface ClientAssertionInput {
  readonly clientId: string;
  /** The authorization server's issuer or token endpoint. */
  readonly audience: string;
  /** Epoch seconds. */
  readonly now: number;
  readonly ttlSeconds?: number;
}

/** Signs a one-time client assertion. */
export function signClientAssertion(key: SigningKey, input: ClientAssertionInput): Promise<string> {
  return new SignJWT({ jti: crypto.randomUUID() })
    .setProtectedHeader({ alg: SIGNING_ALG, kid: key.kid })
    .setIssuer(input.clientId)
    .setSubject(input.clientId)
    .setAudience(input.audience)
    .setIssuedAt(input.now)
    .setNotBefore(input.now)
    .setExpirationTime(input.now + (input.ttlSeconds ?? 60))
    .sign(key.privateKey);
}
