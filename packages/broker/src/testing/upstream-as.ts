import { type JSONWebKeySet, SignJWT } from "jose";
import { authenticateClient, type ClientRecord, createReplayCache } from "../client-auth.ts";
import { generateSigningKey, publicJwks, SIGNING_ALG, type SigningKey } from "../keys.ts";
import { jsonResponse, oauthError, oauthErrorResponse, parseScope, single } from "../oauth.ts";

/**
 * A simulated upstream OAuth authorization server: the kind that guards a
 * third-party MCP server. It is a test double, not a product. It implements
 * just enough to exercise the broker honestly:
 *
 * - the `refresh_token` grant with RFC 8707 `resource` binding and scope narrowing
 * - refresh-token rotation with reuse detection (a reused token revokes the grant)
 * - `private_key_jwt` client authentication
 * - RFC 7009 revocation, and RFC 7662 introspection for the broker and for
 *   registered resource servers (each sees only tokens issued for itself)
 * - JWT access tokens (RFC 9068) whose `aud` is the one resource they are for
 *
 * The interactive consent flow (authorization code + PKCE) is replaced by
 * `issueGrant`, which stands in for "an admin connected this server once".
 */
export interface SimulatedAuthorizationServer {
  readonly issuer: string;
  fetch(request: Request): Promise<Response>;
  jwks(): JSONWebKeySet;
  /** Stand-in for the consent flow: creates a grant and returns its refresh token. */
  issueGrant(grant: SimulatedGrantInput): string;
  /** What happened, for assertions. */
  readonly stats: SimulatedAuthorizationServerStats;
  /** RFC 7662 view of an access token. */
  isActive(accessToken: string): boolean;
}

export interface SimulatedGrantInput {
  readonly clientId: string;
  readonly subject: string;
  readonly resource: string;
  readonly scopes: readonly string[];
}

export interface SimulatedAuthorizationServerStats {
  refreshCalls: number;
  /** Refresh calls that were being processed at the same moment, at most. */
  maxConcurrentRefreshes: number;
  reuseDetected: number;
  revocations: number;
  introspections: number;
  /** One entry per access token issued. Never the token itself. */
  readonly issued: { subject: string; resource: string; scope: string; exp: number }[];
}

/** A resource server allowed to introspect the tokens issued for it, and only those. */
export interface SimulatedResourceServer extends ClientRecord {
  /** Its canonical URI: the `aud` of the tokens it may ask about. */
  readonly resource: string;
}

export interface SimulatedAuthorizationServerOptions {
  readonly issuer: string;
  /** Confidential clients allowed to use this server (the broker). */
  readonly clients: readonly ClientRecord[];
  /** Resource servers allowed to call the introspection endpoint. */
  readonly resourceServers?: readonly SimulatedResourceServer[];
  readonly accessTokenTtlSeconds?: number;
  /** Epoch seconds. Defaults to the wall clock. */
  readonly now?: () => number;
  /** Artificial latency per refresh, to make races visible in tests. */
  readonly refreshDelayMs?: number;
  /**
   * Awaited at the start of every refresh. Tests use it to hold a refresh open
   * while they change the world, instead of racing a timer.
   */
  readonly refreshGate?: () => Promise<void>;
}

interface GrantState {
  readonly clientId: string;
  readonly subject: string;
  readonly resource: string;
  readonly scopes: readonly string[];
  /** The one refresh token that is currently valid. */
  current: string;
  /** Every refresh token this grant has ever had: presenting an old one is reuse. */
  readonly history: Set<string>;
  revoked: boolean;
}

export async function createSimulatedAuthorizationServer(
  options: SimulatedAuthorizationServerOptions,
): Promise<SimulatedAuthorizationServer> {
  const key: SigningKey = await generateSigningKey();
  const now = options.now ?? (() => Math.floor(Date.now() / 1000));
  const ttl = options.accessTokenTtlSeconds ?? 120;
  const clients = new Map(options.clients.map((client) => [client.clientId, client]));
  const resourceServers = new Map(
    (options.resourceServers ?? []).map((server) => [server.clientId, server]),
  );
  for (const id of resourceServers.keys()) {
    if (clients.has(id)) throw new TypeError(`client id ${id} is registered twice`);
  }
  const replay = createReplayCache();
  const grantsByToken = new Map<string, GrantState>();
  /** jti -> live access token; revoked ones are removed. */
  const liveAccessTokens = new Map<string, { exp: number; aud: string }>();
  const stats: SimulatedAuthorizationServerStats = {
    refreshCalls: 0,
    maxConcurrentRefreshes: 0,
    reuseDetected: 0,
    revocations: 0,
    introspections: 0,
    issued: [],
  };
  let inFlight = 0;

  function randomToken(prefix: string): string {
    const bytes = crypto.getRandomValues(new Uint8Array(24));
    return `${prefix}_${Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("")}`;
  }

  function authenticate(
    form: URLSearchParams,
    registry: ReadonlyMap<string, ClientRecord> = clients,
  ) {
    return authenticateClient(form, {
      clients: registry,
      audiences: [options.issuer, `${options.issuer}/token`],
      replay,
      now: now(),
    });
  }

  async function token(form: URLSearchParams): Promise<Response> {
    const client = await authenticate(form);
    if (!client.ok) return oauthErrorResponse(client.error);
    if (form.get("grant_type") !== "refresh_token") {
      return oauthErrorResponse(oauthError("unsupported_grant_type", "only refresh_token"));
    }
    stats.refreshCalls += 1;
    inFlight += 1;
    stats.maxConcurrentRefreshes = Math.max(stats.maxConcurrentRefreshes, inFlight);
    try {
      if (options.refreshGate !== undefined) await options.refreshGate();
      if (options.refreshDelayMs !== undefined) {
        await new Promise((resolve) => setTimeout(resolve, options.refreshDelayMs));
      }
      const presented = form.get("refresh_token") ?? "";
      const grant = grantsByToken.get(presented);
      if (grant === undefined || grant.clientId !== client.value.clientId) {
        return oauthErrorResponse(oauthError("invalid_grant", "unknown refresh token"));
      }
      if (grant.revoked) {
        return oauthErrorResponse(oauthError("invalid_grant", "grant revoked"));
      }
      if (grant.current !== presented) {
        // Reuse of a rotated token: assume theft and kill the whole grant.
        grant.revoked = true;
        stats.reuseDetected += 1;
        return oauthErrorResponse(oauthError("invalid_grant", "refresh token reuse"));
      }
      // RFC 8707: the token is for exactly the resource the grant was made for.
      const resource = single(form, "resource");
      if (!resource.ok || resource.value !== grant.resource) {
        return oauthErrorResponse(oauthError("invalid_target", "resource does not match grant"));
      }
      const requested = form.has("scope") ? parseScope(form.get("scope") ?? "") : [...grant.scopes];
      if (requested === undefined || requested.some((scope) => !grant.scopes.includes(scope))) {
        return oauthErrorResponse(oauthError("invalid_scope", "scope exceeds the grant"));
      }

      const rotated = randomToken("sim_rt");
      grant.current = rotated;
      grant.history.add(rotated);
      grantsByToken.set(rotated, grant);

      const issuedAt = now();
      const exp = issuedAt + ttl;
      const jti = crypto.randomUUID();
      const scope = [...requested].sort().join(" ");
      const accessToken = await new SignJWT({ scope, client_id: grant.clientId, jti })
        .setProtectedHeader({ alg: SIGNING_ALG, kid: key.kid, typ: "at+jwt" })
        .setIssuer(options.issuer)
        .setSubject(grant.subject)
        .setAudience(grant.resource)
        .setIssuedAt(issuedAt)
        .setExpirationTime(exp)
        .sign(key.privateKey);
      liveAccessTokens.set(jti, { exp, aud: grant.resource });
      stats.issued.push({ subject: grant.subject, resource: grant.resource, scope, exp });
      return jsonResponse(200, {
        access_token: accessToken,
        token_type: "Bearer",
        expires_in: ttl,
        scope,
        refresh_token: rotated,
      });
    } finally {
      inFlight -= 1;
    }
  }

  function jtiOf(accessToken: string): string | undefined {
    try {
      const payload = accessToken.split(".")[1] ?? "";
      const json = JSON.parse(atob(payload.replaceAll("-", "+").replaceAll("_", "/"))) as {
        jti?: unknown;
      };
      return typeof json.jti === "string" ? json.jti : undefined;
    } catch {
      return undefined;
    }
  }

  function liveToken(accessToken: string): { exp: number; aud: string } | undefined {
    const jti = jtiOf(accessToken);
    const live = jti === undefined ? undefined : liveAccessTokens.get(jti);
    return live !== undefined && live.exp > now() ? live : undefined;
  }

  function isActive(accessToken: string): boolean {
    return liveToken(accessToken) !== undefined;
  }

  async function revoke(form: URLSearchParams): Promise<Response> {
    const client = await authenticate(form);
    if (!client.ok) return oauthErrorResponse(client.error);
    const presented = form.get("token") ?? "";
    const jti = jtiOf(presented);
    if (jti !== undefined && liveAccessTokens.delete(jti)) stats.revocations += 1;
    const grant = grantsByToken.get(presented);
    if (grant !== undefined && grant.clientId === client.value.clientId) {
      grant.revoked = true;
      stats.revocations += 1;
    }
    // RFC 7009 §2.2: 200 whether or not the token was known.
    return new Response(null, { status: 200, headers: { "cache-control": "no-store" } });
  }

  async function introspect(form: URLSearchParams): Promise<Response> {
    const client = await authenticate(form, new Map([...clients, ...resourceServers]));
    if (!client.ok) return oauthErrorResponse(client.error);
    stats.introspections += 1;
    const live = liveToken(form.get("token") ?? "");
    // RFC 7662 §4: a resource server learns nothing about tokens meant for others.
    const asking = resourceServers.get(client.value.clientId);
    const visible = live !== undefined && (asking === undefined || asking.resource === live.aud);
    return jsonResponse(200, { active: visible });
  }

  function issueGrant(input: SimulatedGrantInput): string {
    const refreshToken = randomToken("sim_rt");
    grantsByToken.set(refreshToken, {
      ...input,
      scopes: [...input.scopes],
      current: refreshToken,
      history: new Set([refreshToken]),
      revoked: false,
    });
    return refreshToken;
  }

  return {
    issuer: options.issuer,
    stats,
    isActive,
    jwks: () => publicJwks(key),
    issueGrant,
    async fetch(request) {
      const url = new URL(request.url);
      const route = `${request.method} ${url.pathname}`;
      if (route === "GET /.well-known/jwks.json") return jsonResponse(200, publicJwks(key));
      if (route === "GET /healthz") return jsonResponse(200, { status: "ok" });
      if (route === "GET /.well-known/oauth-authorization-server") {
        return jsonResponse(200, {
          issuer: options.issuer,
          token_endpoint: `${options.issuer}/token`,
          revocation_endpoint: `${options.issuer}/revoke`,
          introspection_endpoint: `${options.issuer}/introspect`,
          jwks_uri: `${options.issuer}/.well-known/jwks.json`,
          grant_types_supported: ["refresh_token"],
          token_endpoint_auth_methods_supported: ["private_key_jwt"],
        });
      }
      if (request.method !== "POST") return jsonResponse(404, { error: "not_found" });
      const form = new URLSearchParams(await request.text());
      if (route === "POST /token") return token(form);
      if (route === "POST /revoke") return revoke(form);
      if (route === "POST /introspect") return introspect(form);
      if (route === "POST /sim/grants") {
        // Simulator only: stands in for the browser consent flow.
        const client = await authenticate(form);
        if (!client.ok) return oauthErrorResponse(client.error);
        const scopes = parseScope(form.get("scope") ?? "");
        const subject = form.get("subject");
        const resource = form.get("resource");
        if (scopes === undefined || !subject || !resource) {
          return oauthErrorResponse(oauthError("invalid_request", "missing field"));
        }
        const refreshToken = issueGrant({
          clientId: client.value.clientId,
          subject,
          resource,
          scopes,
        });
        return jsonResponse(200, { refresh_token: refreshToken, scope: scopes.join(" ") });
      }
      return jsonResponse(404, { error: "not_found" });
    },
  };
}
