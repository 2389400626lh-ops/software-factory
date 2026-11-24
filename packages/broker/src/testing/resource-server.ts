import { decodeJwt, errors, jwtVerify } from "jose";
import { type KeyResolver, SIGNING_ALG } from "../keys.ts";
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
    return ok({
      subject: payload.sub as string,
      scopes: scope === "" ? [] : scope.split(" "),
      aud: payload.aud,
      exp: payload.exp as number,
    });
  } catch (cause) {
    let reason = "not a JWT";
    if (cause instanceof errors.JWTClaimValidationFailed) reason = `bad ${cause.claim}`;
    else if (cause instanceof errors.JWTExpired) reason = "expired";
    else if (cause instanceof errors.JOSEError) reason = cause.code;
    return err({ ...seen, reason });
  }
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
