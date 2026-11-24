import { signClientAssertion } from "./client-auth.ts";
import type { SigningKey } from "./keys.ts";
import { CLIENT_ASSERTION_TYPE, parseScope } from "./oauth.ts";
import { err, ok, type Result } from "./result.ts";
import { type Secret, secret } from "./secret.ts";
import { type GrantKey, type GrantVault, grantId } from "./vault.ts";

/** An upstream MCP server and the authorization server that guards it. */
export interface UpstreamResource {
  /** Canonical URI of the MCP server: the `resource` and the token's `aud`. */
  readonly resource: string;
  /** The authorization server's issuer identifier. */
  readonly issuer: string;
  readonly tokenEndpoint: string;
  /** RFC 7009. Optional: not every upstream has one. */
  readonly revocationEndpoint?: string;
  /** The broker's client id at this authorization server. */
  readonly clientId: string;
}

export type UpstreamErrorCode =
  /** No refresh token stored for this (issuer, subject, resource). */
  | "needs_connection"
  /** The authorization server refused the refresh token: reconnect. */
  | "grant_rejected"
  /** The authorization server refused the scope. */
  | "scope_rejected"
  /** Network failure, timeout, 5xx or an unusable response. */
  | "unavailable";

export interface UpstreamError {
  readonly code: UpstreamErrorCode;
  readonly detail: string;
}

export interface UpstreamToken {
  readonly accessToken: Secret;
  /** Epoch seconds. */
  readonly expiresAt: number;
  readonly scopes: readonly string[];
}

export interface UpstreamTokenRequest {
  readonly runId: string;
  readonly resource: UpstreamResource;
  readonly subject: string;
  readonly scopes: readonly string[];
}

/**
 * Turns stored refresh tokens into short-lived upstream access tokens.
 *
 * Tokens are cached per run, never shared between runs, so ending a run can
 * drop and revoke exactly that run's tokens.
 */
export interface UpstreamTokenSource {
  get(request: UpstreamTokenRequest): Promise<Result<UpstreamToken, UpstreamError>>;
  /** True when a refresh token is stored for this connection. */
  hasGrant(key: GrantKey): Promise<boolean>;
  /** Forgets and (where the upstream supports it) revokes every token minted for the run. */
  revokeRun(runId: string): Promise<{ revoked: number; failed: number }>;
}

export interface UpstreamTokenSourceOptions {
  readonly vault: GrantVault;
  /** Signs the broker's `private_key_jwt` assertions to upstream authorization servers. */
  readonly clientKey: SigningKey;
  readonly fetch: typeof fetch;
  /** Epoch seconds. */
  readonly now: () => number;
  /** A cached token with less than this left is refreshed instead. Defaults to 15 s. */
  readonly minRemainingSeconds?: number;
  readonly requestTimeoutMs?: number;
}

interface CacheEntry {
  readonly token: UpstreamToken;
  readonly resource: UpstreamResource;
}

export function createUpstreamTokenSource(
  options: UpstreamTokenSourceOptions,
): UpstreamTokenSource {
  const { vault, clientKey, now } = options;
  const minRemaining = options.minRemainingSeconds ?? 15;
  const timeoutMs = options.requestTimeoutMs ?? 5000;
  /** run id -> cache key -> token */
  const cache = new Map<string, Map<string, CacheEntry>>();
  /** Runs whose tokens were revoked: a refresh still in flight must not repopulate the cache. */
  const revokedRuns = new Set<string>();
  /**
   * One refresh at a time per connection. Refresh tokens rotate; two refreshes
   * racing with the same token look like theft to the authorization server,
   * which then revokes the whole grant.
   */
  const locks = new Map<string, Promise<unknown>>();

  function serialized<T>(key: string, task: () => Promise<T>): Promise<T> {
    const previous = locks.get(key) ?? Promise.resolve();
    const next = previous.then(task, task);
    const settled = next.catch(() => undefined);
    locks.set(key, settled);
    void settled.then(() => {
      if (locks.get(key) === settled) locks.delete(key);
    });
    return next;
  }

  async function post(
    url: string,
    resource: UpstreamResource,
    params: Record<string, string>,
  ): Promise<Response> {
    const assertion = await signClientAssertion(clientKey, {
      clientId: resource.clientId,
      audience: resource.issuer,
      now: now(),
    });
    const body = new URLSearchParams({
      ...params,
      client_id: resource.clientId,
      client_assertion_type: CLIENT_ASSERTION_TYPE,
      client_assertion: assertion,
    });
    return options.fetch(url, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
      body: body.toString(),
      redirect: "error",
      signal: AbortSignal.timeout(timeoutMs),
    });
  }

  async function refresh(
    key: GrantKey,
    request: UpstreamTokenRequest,
  ): Promise<Result<UpstreamToken, UpstreamError>> {
    const grant = await vault.get(key);
    if (grant === undefined) return err({ code: "needs_connection", detail: "no stored grant" });
    const scopes = [...request.scopes].sort();
    if (scopes.some((scope) => !grant.scopes.includes(scope))) {
      return err({ code: "scope_rejected", detail: "the connection was not granted this scope" });
    }
    // RFC 6749 §6: a refresh without `scope` returns everything the grant has.
    // Asking for "nothing" from a scoped grant would therefore widen, not narrow.
    if (scopes.length === 0 && grant.scopes.length > 0) {
      return err({ code: "scope_rejected", detail: "an empty scope would widen to the grant" });
    }
    let response: Response;
    let body: unknown;
    try {
      response = await post(request.resource.tokenEndpoint, request.resource, {
        grant_type: "refresh_token",
        refresh_token: grant.refreshToken.expose(),
        // RFC 8707: bind the access token to this one MCP server.
        resource: request.resource.resource,
        ...(scopes.length > 0 ? { scope: scopes.join(" ") } : {}),
      });
      body = await response.json();
    } catch {
      return err({ code: "unavailable", detail: "token endpoint unreachable or not JSON" });
    }
    if (typeof body !== "object" || body === null) {
      return err({ code: "unavailable", detail: "token endpoint returned a non-object" });
    }
    const fields = body as Record<string, unknown>;

    if (!response.ok) {
      const code = typeof fields.error === "string" ? fields.error : `http_${response.status}`;
      if (code === "invalid_grant") {
        // The refresh token is dead. Keeping it would only repeat the failure.
        await vault.delete(key);
        return err({ code: "grant_rejected", detail: code });
      }
      if (code === "invalid_scope") return err({ code: "scope_rejected", detail: code });
      return err({ code: "unavailable", detail: code });
    }

    // Store a rotated refresh token before anything else can fail: losing it
    // would strand the connection.
    if (typeof fields.refresh_token === "string" && fields.refresh_token.length > 0) {
      await vault.put(key, { refreshToken: secret(fields.refresh_token), scopes: grant.scopes });
    }
    const accessToken = fields.access_token;
    const expiresIn = fields.expires_in;
    if (typeof accessToken !== "string" || accessToken.length === 0) {
      return err({ code: "unavailable", detail: "no access_token in response" });
    }
    if (typeof fields.token_type !== "string" || fields.token_type.toLowerCase() !== "bearer") {
      return err({ code: "unavailable", detail: "unsupported token_type" });
    }
    if (typeof expiresIn !== "number" || !Number.isFinite(expiresIn) || expiresIn <= 0) {
      // Without a lifetime the broker cannot bound the token, so it refuses it.
      return err({ code: "unavailable", detail: "no usable expires_in in response" });
    }
    // RFC 6749 §5.1: an omitted scope means "as requested". A widened one is refused.
    let granted = scopes;
    if (typeof fields.scope === "string") {
      const parsed = parseScope(fields.scope);
      if (parsed === undefined || parsed.some((scope) => !scopes.includes(scope))) {
        return err({ code: "scope_rejected", detail: "upstream granted more than was asked" });
      }
      granted = parsed.sort();
    }
    return ok({
      accessToken: secret(accessToken),
      expiresAt: now() + Math.floor(expiresIn),
      scopes: granted,
    });
  }

  return {
    get(request) {
      const key: GrantKey = {
        issuer: request.resource.issuer,
        subject: request.subject,
        resource: request.resource.resource,
      };
      const cacheKey = JSON.stringify([grantId(key), [...request.scopes].sort()]);
      const cached = cache.get(request.runId)?.get(cacheKey);
      if (cached !== undefined && cached.token.expiresAt - now() >= minRemaining) {
        return Promise.resolve(ok(cached.token));
      }
      return serialized(grantId(key), async () => {
        // Another caller may have refreshed while this one waited for the lock.
        const fresh = cache.get(request.runId)?.get(cacheKey);
        if (fresh !== undefined && fresh.token.expiresAt - now() >= minRemaining) {
          return ok(fresh.token);
        }
        const result = await refresh(key, request);
        if (!result.ok) return result;
        if (revokedRuns.has(request.runId)) {
          await revoke(request.resource, result.value.accessToken);
          return err({ code: "grant_rejected", detail: "run ended during refresh" } as const);
        }
        let perRun = cache.get(request.runId);
        if (perRun === undefined) {
          perRun = new Map();
          cache.set(request.runId, perRun);
        }
        perRun.set(cacheKey, { token: result.value, resource: request.resource });
        return result;
      });
    },

    async hasGrant(key) {
      return (await vault.get(key)) !== undefined;
    },

    async revokeRun(runId) {
      revokedRuns.add(runId);
      const entries = [...(cache.get(runId)?.values() ?? [])];
      cache.delete(runId);
      const outcomes = await Promise.all(
        entries.map((entry) => revoke(entry.resource, entry.token.accessToken)),
      );
      return {
        revoked: outcomes.filter(Boolean).length,
        failed: outcomes.filter((done) => !done).length,
      };
    },
  };

  /** RFC 7009. Best effort: a failure is reported, and the token still expires soon. */
  async function revoke(resource: UpstreamResource, token: Secret): Promise<boolean> {
    if (resource.revocationEndpoint === undefined) return false;
    try {
      const response = await post(resource.revocationEndpoint, resource, {
        token: token.expose(),
        token_type_hint: "access_token",
      });
      return response.ok;
    } catch {
      return false;
    }
  }
}
