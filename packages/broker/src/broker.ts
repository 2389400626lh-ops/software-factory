import type { JSONWebKeySet } from "jose";
import { type AdminCommand, verifyAdminCommand } from "./admin.ts";
import { createReplayCache } from "./client-auth.ts";
import {
  type AuditEvent,
  type ExchangeContext,
  exchangeToken,
  type GatewayClient,
} from "./exchange.ts";
import { type KeyResolver, publicJwks, type SigningKey } from "./keys.ts";
import { jsonResponse, oauthError, oauthErrorResponse, TOKEN_EXCHANGE_GRANT } from "./oauth.ts";
import { createRunRegistry, type RunRegistry } from "./runs.ts";
import type { Secret } from "./secret.ts";
import {
  createUpstreamTokenSource,
  type UpstreamResource,
  type UpstreamTokenSource,
} from "./upstream.ts";
import { createMemoryVault, type GrantKey, type GrantVault } from "./vault.ts";

export interface BrokerConfig {
  /** This broker's issuer identifier, for example `https://broker.internal`. */
  readonly issuer: string;
  /** The coordinator that signs run tokens and admin commands. */
  readonly runIssuer: string;
  readonly runKeys: KeyResolver;
  /** Gateways allowed to exchange tokens. */
  readonly gateways: readonly GatewayClient[];
  /** Upstream MCP servers the broker can mint tokens for. */
  readonly resources: readonly UpstreamResource[];
  /** The broker's own key, used for `private_key_jwt` at upstream authorization servers. */
  readonly clientKey: SigningKey;
  readonly vault?: GrantVault;
  readonly runs?: RunRegistry;
  readonly fetch?: typeof fetch;
  /** Epoch seconds. Defaults to the wall clock. */
  readonly now?: () => number;
  /** Cap on the `expires_in` reported to the gateway. Defaults to 300 s. */
  readonly maxTokenTtlSeconds?: number;
  readonly audit?: (event: AuditEvent) => void;
}

export interface MissingConnection {
  readonly resource: string;
  readonly subject: string;
  readonly reason: "unknown_resource" | "needs_connection";
}

export type StartRunResult =
  | { readonly status: "registered" }
  | { readonly status: "needs_connection"; readonly missing: readonly MissingConnection[] }
  | { readonly status: "run_ended" };

export interface Broker {
  /** The HTTP surface, as a fetch-style handler. */
  fetch(request: Request): Promise<Response>;
  /** Stores the refresh token a connection flow produced. */
  connect(key: GrantKey, grant: { refreshToken: Secret; scopes: readonly string[] }): Promise<void>;
  /** Checks that every connection a run needs exists, before the run starts. */
  preflight(actor: string, resources: readonly string[]): Promise<MissingConnection[]>;
  startRun(run: Extract<AdminCommand, { cmd: "run.start" }>["run"]): Promise<StartRunResult>;
  endRun(runId: string): Promise<{ known: boolean; revoked: number; failed: number }>;
  /** The broker's public keys, for upstream authorization servers. */
  jwks(): JSONWebKeySet;
}

const MAX_BODY_BYTES = 64 * 1024;

export function createBroker(config: BrokerConfig): Broker {
  const now = config.now ?? (() => Math.floor(Date.now() / 1000));
  const audit = config.audit ?? (() => undefined);
  const vault = config.vault ?? createMemoryVault();
  const runs = config.runs ?? createRunRegistry();
  const resources = new Map(config.resources.map((resource) => [resource.resource, resource]));
  const tokens: UpstreamTokenSource = createUpstreamTokenSource({
    vault,
    clientKey: config.clientKey,
    fetch: config.fetch ?? fetch,
    now,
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
    replay: createReplayCache(),
    runs,
    resources,
    tokens,
    maxTokenTtlSeconds: config.maxTokenTtlSeconds ?? 300,
    audit,
  };
  const adminReplay = createReplayCache();

  const broker: Broker = {
    async connect(key, grant) {
      await vault.put(key, { refreshToken: grant.refreshToken, scopes: [...grant.scopes] });
      audit({
        at: now(),
        event: "connection.stored",
        actor: key.subject,
        resource: key.resource,
        scopes: grant.scopes,
      });
    },

    async preflight(actor, wanted) {
      const missing: MissingConnection[] = [];
      for (const resource of wanted) {
        const upstream = resources.get(resource);
        if (upstream === undefined) {
          missing.push({ resource, subject: actor, reason: "unknown_resource" });
        } else if (
          !(await tokens.hasGrant({ issuer: upstream.issuer, subject: actor, resource }))
        ) {
          missing.push({ resource, subject: actor, reason: "needs_connection" });
        }
      }
      return missing;
    },

    async startRun(run) {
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
      if (runs.register({ runId: run.id, jti: run.jti, exp: run.exp }) === "ended") {
        audit({ at: now(), event: "run.start_refused", run_id: run.id, reason: "run_ended" });
        return { status: "run_ended" };
      }
      audit({ at: now(), event: "run.started", run_id: run.id, actor: run.actor });
      return { status: "registered" };
    },

    async endRun(runId) {
      // Mark the run dead first, so nothing new is issued while tokens are revoked.
      const known = runs.end(runId);
      const { revoked, failed } = await tokens.revokeRun(runId);
      audit({ at: now(), event: "run.ended", run_id: runId, detail: { known, revoked, failed } });
      return { known, revoked, failed };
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
            keys: config.runKeys,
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
    const started = await broker.startRun(command.value.run);
    return jsonResponse(started.status === "registered" ? 200 : 409, started);
  }

  return broker;
}

/** Reads a request body as text, refusing anything over the limit. */
async function readBody(request: Request): Promise<string | undefined> {
  const declared = Number(request.headers.get("content-length") ?? "0");
  if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) return undefined;
  const bytes = new Uint8Array(await request.arrayBuffer());
  if (bytes.byteLength > MAX_BODY_BYTES) return undefined;
  return new TextDecoder().decode(bytes);
}
