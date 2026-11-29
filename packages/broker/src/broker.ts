import type { JSONWebKeySet } from "jose";
import { type AdminCommand, type RequiredConnection, verifyAdminCommand } from "./admin.ts";
import { createReplayCache, type ReplayCache } from "./client-auth.ts";
import {
  type AuditEvent,
  type ExchangeContext,
  exchangeToken,
  type GatewayClient,
} from "./exchange.ts";
import { type KeyResolver, publicJwks, type SigningKey } from "./keys.ts";
import { leaseScope } from "./lease.ts";
import { jsonResponse, oauthError, oauthErrorResponse, TOKEN_EXCHANGE_GRANT } from "./oauth.ts";
import { createRunRegistry, type LeaseRenewal, type RunRegistry } from "./runs.ts";
import type { Secret } from "./secret.ts";
import {
  createUpstreamTokenSource,
  type RevocationResult,
  type UpstreamResource,
  type UpstreamTokenSource,
  type UpstreamTokenSourceOptions,
} from "./upstream.ts";
import { createMemoryVault, type GrantKey, type GrantVault } from "./vault.ts";

export interface BrokerConfig {
  /** This broker's issuer identifier, for example `https://broker.internal`. */
  readonly issuer: string;
  /** The coordinator that signs run tokens and admin commands. */
  readonly runIssuer: string;
  readonly runKeys: KeyResolver;
  readonly replay?: ReplayCache;
  /** Gateways allowed to exchange tokens. */
  readonly gateways: readonly GatewayClient[];
  /** Upstream MCP servers the broker can mint tokens for. */
  readonly resources: readonly UpstreamResource[];
  /** The broker's own key, used for `private_key_jwt` at upstream authorization servers. */
  readonly clientKey: SigningKey;
  readonly vault?: GrantVault;
  readonly runs?: RunRegistry;
  readonly fetch?: UpstreamTokenSourceOptions["fetch"];
  /** Epoch seconds. Defaults to the wall clock. */
  readonly now?: () => number;
  /** Cap on the `expires_in` reported to the gateway. Defaults to 300 s. */
  readonly maxTokenTtlSeconds?: number;
  readonly audit?: (event: AuditEvent) => void;
  /** Timeouts and queue limits for requests to upstream authorization servers. */
  readonly upstream?: Pick<
    UpstreamTokenSourceOptions,
    "requestTimeoutMs" | "maxQueueWaitMs" | "maxQueuedPerConnection" | "maxQueuedPerRun"
  >;
}

export interface MissingConnection {
  readonly resource: string;
  readonly subject: string;
  /**
   * `insufficient_scope`: a connection exists, but its grant lacks a scope the
   * run needs. Reconnecting with that scope fixes it.
   */
  readonly reason: "unknown_resource" | "needs_connection" | "insufficient_scope";
  /** With `insufficient_scope`: the scopes the grant lacks. */
  readonly missingScopes?: readonly string[];
}

/** What ending a run did to its upstream tokens. */
export interface EndRunResult extends RevocationResult {
  /** False when the run was never registered. It is remembered as ended anyway. */
  readonly known: boolean;
}

export type StartRunResult =
  | { readonly status: "registered" }
  | { readonly status: "needs_connection"; readonly missing: readonly MissingConnection[] }
  | { readonly status: "run_ended" };

export interface Broker {
  /** The HTTP surface, as a fetch-style handler. */
  fetch(request: Request): Promise<Response>;
  /**
   * Stores the refresh token a connection flow produced, replacing any earlier
   * grant for the same connection. Active runs are affected at once: tokens
   * minted from the earlier grant are no longer handed out and are revoked.
   * This is the only way a grant may be written: the vault must not be
   * changed behind the broker's back.
   */
  connect(
    key: GrantKey,
    grant: { refreshToken: Secret; scopes: readonly string[] },
  ): Promise<RevocationResult>;
  connectedAt(key: GrantKey): Promise<string | undefined>;
  /** Removes a connection. Takes effect for active runs the same way `connect` does. */
  disconnect(key: GrantKey): Promise<RevocationResult>;
  /**
   * Checks, before a run starts, that every connection it needs exists and was
   * granted the scopes the run's profile uses.
   */
  preflight(actor: string, resources: readonly RequiredConnection[]): Promise<MissingConnection[]>;
  startRun(
    run: Extract<AdminCommand, { cmd: "run.start" }>["run"],
    /** A local caller can confirm the current lease deadline after the async grant checks. */
    confirmExpiry?: () => Promise<number>,
  ): Promise<StartRunResult>;
  /**
   * Ends a run and revokes its upstream tokens. Idempotent, and worth
   * repeating while `failed` is above zero: each call retries the revocations
   * that have not been acknowledged yet.
   */
  endRun(runId: string): Promise<EndRunResult>;
  revokeLease(runId: string, leaseId: string): Promise<RevocationResult>;
  /** Resolve the token's lease from its registered jti and revoke all access on that lease. */
  revokeLeaseByTokenId(jti: string): Promise<EndRunResult>;
  /**
   * Moves the lease's deadline later, within its cap, and says what it did: `renewed` with the
   * deadline now in force (epoch seconds), `no_token` when no token was registered under the
   * lease yet, or `ended` (P2-F27).
   */
  renewLease(runId: string, leaseId: string, expiresAt: number): LeaseRenewal;
  /** The broker's public keys, for upstream authorization servers. */
  jwks(): JSONWebKeySet;
}

const MAX_BODY_BYTES = 64 * 1024;

export function createBroker(config: BrokerConfig): Broker {
  return buildBroker(config);
}

/** Both resolvers must expose populated public JWKS snapshots at startup, including
 * any keys retained during rotation. Local resolvers and signing rings expose them directly. */
export function createLeaseBroker(
  config: BrokerConfig & {
    adminKeys: KeyResolver;
    runs: RunRegistry;
    vault: GrantVault;
    replay: ReplayCache;
  },
): Broker {
  const runKeys = config.runKeys.jwks?.()?.keys;
  const adminKeys = config.adminKeys?.jwks?.()?.keys;
  if (
    !runKeys?.length ||
    !adminKeys?.length ||
    runKeys.some((key) => !key.kid) ||
    adminKeys.some((admin) => !admin.kid || runKeys.some((run) => run.kid === admin.kid))
  )
    throw new TypeError("separate run and admin keys required");
  return buildBroker(config, config.adminKeys);
}

function buildBroker(config: BrokerConfig, adminKeys?: KeyResolver): Broker {
  const now = config.now ?? (() => Math.floor(Date.now() / 1000));
  const audit = config.audit ?? (() => undefined);
  const vault = config.vault ?? createMemoryVault();
  const runs = config.runs ?? createRunRegistry();
  const resources = new Map(config.resources.map((resource) => [resource.resource, resource]));
  const tokens: UpstreamTokenSource = createUpstreamTokenSource({
    vault,
    clientKey: config.clientKey,
    fetch: config.fetch ?? fetch,
    skipAccessRevocation: ({ resource, issuer }) => {
      const configured = resources.get(resource);
      return configured?.issuer === issuer && configured.revocationCascadesToRefreshToken === true;
    },
    now,
    ...config.upstream,
  });
  const issuer = config.issuer;
  const tokenEndpoint = `${issuer}/token`;
  const context: ExchangeContext = {
    now,
    issuer,
    tokenEndpoint,
    runIssuer: config.runIssuer,
    runKeys: config.runKeys,
    gateways: new Map(config.gateways.map((gateway) => [gateway.clientId, gateway])),
    requireLease: adminKeys !== undefined,
    replay: config.replay ?? createReplayCache(),
    runs,
    resources,
    tokens,
    maxTokenTtlSeconds: config.maxTokenTtlSeconds ?? 300,
    audit,
  };
  const adminReplay = config.replay ?? createReplayCache();

  const broker: Broker = {
    async connect(key, grant) {
      const retired = await tokens.replaceGrant(key, {
        connectedAt: new Date(now() * 1000).toISOString(),
        refreshToken: grant.refreshToken,
        scopes: [...grant.scopes],
      });
      audit({
        at: now(),
        event: "connection.stored",
        actor: key.subject,
        resource: key.resource,
        scopes: grant.scopes,
        detail: { retired },
      });
      return retired;
    },

    async connectedAt(key) {
      return (await vault.get(key))?.connectedAt;
    },

    async disconnect(key) {
      const retired = await tokens.replaceGrant(key, undefined);
      audit({
        at: now(),
        event: "connection.removed",
        actor: key.subject,
        resource: key.resource,
        detail: { retired },
      });
      return retired;
    },

    async preflight(actor, wanted) {
      const missing: MissingConnection[] = [];
      for (const { resource, scopes, subject = actor } of wanted) {
        const upstream = resources.get(resource);
        if (upstream === undefined) {
          missing.push({ resource, subject, reason: "unknown_resource" });
          continue;
        }
        const granted = await tokens.grantScopes({
          issuer: upstream.issuer,
          subject,
          resource,
        });
        if (granted === undefined) {
          missing.push({ resource, subject, reason: "needs_connection" });
          continue;
        }
        const missingScopes = scopes.filter((scope) => !granted.includes(scope));
        if (missingScopes.length > 0) {
          missing.push({ resource, subject, reason: "insufficient_scope", missingScopes });
        }
      }
      return missing;
    },

    async startRun(run, confirmExpiry) {
      const missing = await broker.preflight(run.actor, run.resources);
      if (missing.length > 0) {
        audit({
          at: now(),
          event: "run.start_refused",
          run_id: run.id,
          actor: run.actor,
          reason: "needs_connection",
          detail: { missing },
        });
        return { status: "needs_connection", missing };
      }
      const lease =
        confirmExpiry && run.lease ? { ...run.lease, expiresAt: await confirmExpiry() } : run.lease;
      if (
        (adminKeys && !lease) ||
        (lease && (lease.startedAt > now() || lease.expiresAt <= now() || run.exp <= now())) ||
        runs.register({
          runId: run.id,
          jti: run.jti,
          exp: run.exp,
          ...(lease && { lease }),
        }) === "ended"
      ) {
        audit({ at: now(), event: "run.start_refused", run_id: run.id, reason: "run_ended" });
        return { status: "run_ended" };
      }
      audit({ at: now(), event: "run.started", run_id: run.id, actor: run.actor });
      return { status: "registered" };
    },

    renewLease(runId, leaseId, expiresAt) {
      return runs.renewLease(runId, leaseId, expiresAt, now());
    },
    async revokeLeaseByTokenId(jti) {
      const leases = runs.leasesForToken(jti);
      return {
        known: leases.length > 0,
        ...combineRevocations(
          await Promise.all(leases.map(({ runId, leaseId }) => broker.revokeLease(runId, leaseId))),
        ),
      };
    },
    async revokeLease(runId, leaseId) {
      runs.revokeLease(runId, leaseId);
      return tokens.revokeRun(leaseScope(runId, leaseId));
    },
    async endRun(runId) {
      // Mark the run dead first, so nothing new is issued while tokens are revoked.
      const scopes = [runId, ...runs.leaseIds(runId).map((id) => leaseScope(runId, id))];
      const known = runs.end(runId, tokens.latestExpiry(scopes));
      const batches = await Promise.all(scopes.map((scope) => tokens.revokeRun(scope)));
      const summary = { known, ...combineRevocations(batches) };
      audit({ at: now(), event: "run.ended", run_id: runId, detail: summary });
      return summary;
    },

    jwks() {
      return publicJwks(config.clientKey);
    },

    async fetch(request) {
      const url = new URL(request.url);
      const route = `${request.method} ${url.pathname}`;
      try {
        switch (route) {
          case "POST /token":
            return await handleToken(request);
          case "POST /admin/commands":
            return await handleAdmin(request);
          case "GET /.well-known/jwks.json":
            return jsonResponse(200, broker.jwks());
          case "GET /.well-known/oauth-authorization-server":
            return jsonResponse(200, {
              issuer,
              token_endpoint: tokenEndpoint,
              jwks_uri: `${issuer}/.well-known/jwks.json`,
              grant_types_supported: [TOKEN_EXCHANGE_GRANT],
              token_endpoint_auth_methods_supported: ["private_key_jwt"],
              token_endpoint_auth_signing_alg_values_supported: ["ES256"],
            });
          case "GET /healthz":
            return jsonResponse(200, { status: "ok" });
          default:
            return jsonResponse(404, { error: "not_found" });
        }
      } catch {
        // Never echo an internal error: it could carry token material.
        return oauthErrorResponse(oauthError("server_error", "unhandled exception"));
      }
    },
  };

  async function handleToken(request: Request): Promise<Response> {
    const type = request.headers.get("content-type") ?? "";
    if (type.split(";")[0]?.trim().toLowerCase() !== "application/x-www-form-urlencoded") {
      return oauthErrorResponse(oauthError("invalid_request", "wrong content type"));
    }
    // Client credentials belong in the body as a signed assertion, nowhere else.
    if (request.headers.has("authorization")) {
      return oauthErrorResponse(oauthError("invalid_client", "authorization header not accepted"));
    }
    const body = await readBody(request);
    if (body === undefined) {
      return oauthErrorResponse(oauthError("invalid_request", "body too large"));
    }
    const result = await exchangeToken(new URLSearchParams(body), context);
    return result.ok ? jsonResponse(200, result.value) : oauthErrorResponse(result.error);
  }

  async function handleAdmin(request: Request): Promise<Response> {
    const header = request.headers.get("authorization") ?? "";
    const token = /^Bearer ([A-Za-z0-9._~+/-]+=*)$/.exec(header)?.[1];
    const command =
      token === undefined
        ? ({ ok: false, error: "no bearer token" } as const)
        : await verifyAdminCommand(token, {
            issuer: config.runIssuer,
            brokerIssuer: issuer,
            keys: adminKeys ?? config.runKeys,
            replay: adminReplay,
            now: now(),
          });
    if (!command.ok) {
      audit({ at: now(), event: "admin.denied", reason: command.error });
      return jsonResponse(401, { error: "unauthorized" }, { "www-authenticate": "Bearer" });
    }
    if (command.value.cmd === "run.end") {
      return jsonResponse(200, { status: "ended", ...(await broker.endRun(command.value.run.id)) });
    }
    if (command.value.cmd === "lease.revoke_by_token") {
      return jsonResponse(200, {
        status: "revoked",
        ...(await broker.revokeLeaseByTokenId(command.value.tokenId)),
      });
    }
    if (command.value.cmd === "lease.renew") {
      const { id, leaseId, expiresAt } = command.value.run;
      const renewal = broker.renewLease(id, leaseId, expiresAt);
      const renewed = renewal.status === "renewed";
      return jsonResponse(renewed ? 200 : 409, { renewed, ...renewal });
    }
    if (command.value.cmd === "lease.revoke") {
      return jsonResponse(200, {
        status: "revoked",
        ...(await broker.revokeLease(command.value.run.id, command.value.run.leaseId)),
      });
    }
    const started = await broker.startRun(command.value.run);
    return jsonResponse(started.status === "registered" ? 200 : 409, started);
  }

  return broker;
}

function combineRevocations(batches: RevocationResult[]): RevocationResult {
  let revoked = 0,
    failed = 0,
    pending = 0;
  let pendingUntil: number | undefined;
  for (const batch of batches) {
    revoked += batch.revoked;
    failed += batch.failed;
    pending += batch.pending;
    if (batch.pendingUntil !== undefined)
      pendingUntil = Math.max(pendingUntil ?? 0, batch.pendingUntil);
  }
  return { revoked, failed, pending, ...(pendingUntil !== undefined && { pendingUntil }) };
}

/** Reads a request body as text, refusing anything over the limit. */
async function readBody(request: Request): Promise<string | undefined> {
  const declared = Number(request.headers.get("content-length") ?? "0");
  if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) return undefined;
  const bytes = new Uint8Array(await request.arrayBuffer());
  if (bytes.byteLength > MAX_BODY_BYTES) return undefined;
  return new TextDecoder().decode(bytes);
}
