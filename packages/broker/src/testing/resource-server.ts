import { decodeJwt, errors, jwtVerify } from "jose";
import { signClientAssertion } from "../client-auth.ts";
import { type KeyResolver, SIGNING_ALG, type SigningKey } from "../keys.ts";
import { CLIENT_ASSERTION_TYPE } from "../oauth.ts";
import { err, ok, type Result } from "../result.ts";

/**
 * How an upstream MCP server (an OAuth resource server) checks a bearer token.
 * This is the last line of defence: it holds even if the gateway is confused
 * or misconfigured. MCP's authorization spec requires it: a server must accept
 * only tokens issued for itself, and must not accept passed-through tokens.
 */
export interface ResourceServerOptions {
  /** The upstream authorization server this resource trusts. */
  readonly issuer: string;
  /** This server's own canonical URI. */
  readonly audience: string;
  readonly keys: KeyResolver;
  /** Epoch seconds. */
  readonly now: number;
  /**
   * Asks the authorization server whether the token is still live (RFC 7662
   * introspection, or an equivalent revocation feed). A signature and an
   * unexpired `exp` only say the token was issued; this says it has not been
   * revoked since. It is consulted for every token that passes the offline
   * checks. False, or a failure to answer, rejects the token.
   *
   * A resource server that leaves this out is one where a revoked token works
   * until it expires, so the option is required: there is no silent default.
   */
  readonly isActive: (token: string) => boolean | Promise<boolean>;
}

export interface AcceptedToken {
  readonly subject: string;
  readonly scopes: readonly string[];
  readonly aud: string;
  readonly exp: number;
}

export interface RejectedToken {
  readonly reason: string;
  /** Read from the unverified token, for the audit log only. */
  readonly aud: string | undefined;
  readonly exp: number | undefined;
}

export async function verifyUpstreamAccessToken(
  token: string,
  options: ResourceServerOptions,
): Promise<Result<AcceptedToken, RejectedToken>> {
  const seen = peek(token);
  let accepted: AcceptedToken;
  try {
    const { payload } = await jwtVerify(token, options.keys, {
      algorithms: [SIGNING_ALG],
      typ: "at+jwt",
      issuer: options.issuer,
      audience: options.audience,
      currentDate: new Date(options.now * 1000),
      clockTolerance: 0,
      requiredClaims: ["iss", "sub", "aud", "exp"],
    });
    if (typeof payload.aud !== "string") return err({ ...seen, reason: "multiple audiences" });
    const scope = typeof payload.scope === "string" ? payload.scope : "";
    accepted = {
      subject: payload.sub as string,
      scopes: scope === "" ? [] : scope.split(" "),
      aud: payload.aud,
      exp: payload.exp as number,
    };
  } catch (cause) {
    let reason = "not a JWT";
    if (cause instanceof errors.JWTClaimValidationFailed) reason = `bad ${cause.claim}`;
    else if (cause instanceof errors.JWTExpired) reason = "expired";
    else if (cause instanceof errors.JOSEError) reason = cause.code;
    return err({ ...seen, reason });
  }
  // Last, and only for a token that is otherwise good: has it been revoked?
  let active: boolean;
  try {
    active = await options.isActive(token);
  } catch {
    return err({ ...seen, reason: "revocation state unavailable" });
  }
  if (!active) return err({ ...seen, reason: "revoked" });
  return ok(accepted);
}

export interface IntrospectionClientOptions {
  /** The authorization server's RFC 7662 endpoint. */
  readonly endpoint: string;
  /** The authorization server's issuer: the audience of the client assertion. */
  readonly issuer: string;
  /** This resource server's client id at the authorization server. */
  readonly clientId: string;
  readonly key: SigningKey;
  readonly fetch?: typeof fetch;
  /** Epoch seconds. Defaults to the wall clock. */
  readonly now?: () => number;
  readonly timeoutMs?: number;
}

/**
 * An `isActive` for `verifyUpstreamAccessToken` that asks the authorization
 * server on every call and caches nothing, so a revocation is seen by the very
 * next request. Any answer other than a clear `active: true` throws or returns
 * false, and the token is refused.
 */
export function createIntrospectionClient(
  options: IntrospectionClientOptions,
): (token: string) => Promise<boolean> {
  const doFetch = options.fetch ?? fetch;
  const now = options.now ?? (() => Math.floor(Date.now() / 1000));
  return async (token) => {
    const body = new URLSearchParams({
      token,
      token_type_hint: "access_token",
      client_id: options.clientId,
      client_assertion_type: CLIENT_ASSERTION_TYPE,
      client_assertion: await signClientAssertion(options.key, {
        clientId: options.clientId,
        audience: options.issuer,
        now: now(),
      }),
    });
    const response = await doFetch(options.endpoint, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
      body: body.toString(),
      redirect: "error",
      signal: AbortSignal.timeout(options.timeoutMs ?? 5000),
    });
    if (!response.ok) throw new Error(`introspection answered ${response.status}`);
    const answer: unknown = await response.json();
    return typeof answer === "object" && answer !== null && "active" in answer
      ? answer.active === true
      : false;
  };
}

/** Unverified `aud` and `exp`, for logging what arrived. Never used for a decision. */
function peek(token: string): { aud: string | undefined; exp: number | undefined } {
  try {
    const { aud, exp } = decodeJwt(token);
    return { aud: Array.isArray(aud) ? aud.join(" ") : aud, exp };
  } catch {
    return { aud: undefined, exp: undefined };
  }
}
