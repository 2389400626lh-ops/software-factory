/**
 * Synthetic stand-ins for Wave 3's integrations in `factory up` (P2-39), shared by the in-process
 * tests (up-wave3.test.ts) and the cross-process coordinator (serve-workers/coordinator-proc.ts).
 * None calls a real service:
 *
 * - **The MCP gateway** is a fake container runtime whose "container" is a loopback server on the
 *   port the gateway would publish, answering 401 without a bearer, as the pinned listener does
 *   (P2-30's own test, up-mcp.test.ts).
 * - **The MCP server's authorization server** is ADR-0006's simulated one
 *   (`createSimulatedAuthorizationServer`), behind a transport that also answers the resource's
 *   protected-resource metadata and a device flow, following RFC 9728 and RFC 8628.
 * - **The tailnet** is a fake factory-net node API: WhoIs answers one person, `expose` records the
 *   private Unix socket each listener asks to be exposed, so a test sends requests to it as
 *   factory-net would, with `Factory-Net-Remote-Addr`.
 * - **Sentry** is a signed issue-alert delivery (Sentry's webhook documentation, read 2026-11-25:
 *   https://docs.sentry.io/integrations/integration-platform/webhooks/issue-alerts/).
 */
import { createHmac } from "node:crypto";
import { REMOTE_ADDR_HEADER, send } from "@agentrail/net";
import { keyResolver, publicJwks, type SigningKey, serve } from "../../../broker/src/index.ts";
import { createSimulatedAuthorizationServer } from "../../../broker/src/testing/index.ts";
import type { DockerGatewayLaunch } from "../../../mcp-gateway/src/index.ts";
import type { McpGatewayRuntime } from "../../src/up-mcp-docker.ts";
import type { DataPlane, ServeWorkersRuntime } from "../../src/up-serve-workers.ts";

export const MCP_RESOURCE = "https://tracker.example/mcp";
export const MCP_ISSUER = "https://authorization.example";
export const MCP_CLIENT_ID = "https://factory.example/client.json";

/** A container runtime for the MCP gateway whose container is a loopback stand-in. */
export function fakeMcpGateway() {
  const launches: DockerGatewayLaunch[] = [];
  let removed = 0;
  let server: Awaited<ReturnType<typeof serve>> | undefined;
  const runtime: McpGatewayRuntime = {
    name: "sf-p2-39-fake-gateway",
    network: "sf-p2-39-fake-net",
    brokerHost: "127.0.0.1",
    docker: {
      async start(launch) {
        launches.push(launch);
        server = await serve(
          (request) =>
            request.headers.get("authorization")
              ? Response.json({ jsonrpc: "2.0", id: 1, result: {} })
              : new Response(null, { status: 401 }),
          { port: launch.publish.port },
        );
        return "sf-p2-39-fake-container";
      },
      async wait(_id, signal) {
        if (!signal.aborted)
          await new Promise<void>((resolve) =>
            signal.addEventListener("abort", () => resolve(), { once: true }),
          );
      },
      async remove() {
        await server?.close();
        server = undefined;
        removed++;
      },
    },
  };
  return { runtime, launches, removed: () => removed };
}

/**
 * The MCP server's side of a connection: its protected-resource metadata, its authorization
 * server's metadata and device flow, and the simulated server's token endpoint. `actor` is the
 * subject a granted refresh token is for (`bot:<team>` for a team connection).
 */
export async function fakeMcpAuthorization(options: {
  clientKey: SigningKey;
  actor: string;
  now?: () => number;
}) {
  const now = options.now ?? (() => Math.floor(Date.now() / 1000));
  const as = await createSimulatedAuthorizationServer({
    issuer: MCP_ISSUER,
    now,
    clients: [
      { clientId: MCP_CLIENT_ID, keys: keyResolver({ jwks: publicJwks(options.clientKey) }) },
    ],
  });
  const calls: string[] = [];
  async function transport(url: URL, init: RequestInit): Promise<Response | undefined> {
    calls.push(url.href);
    switch (url.href) {
      case MCP_RESOURCE:
        return new Response(null, { status: 401 });
      case "https://tracker.example/.well-known/oauth-protected-resource/mcp":
        return Response.json({ resource: MCP_RESOURCE, authorization_servers: [MCP_ISSUER] });
      case `${MCP_ISSUER}/.well-known/oauth-authorization-server`:
        return Response.json({
          issuer: MCP_ISSUER,
          client_id_metadata_document_supported: true,
          device_authorization_endpoint: `${MCP_ISSUER}/device`,
          token_endpoint: `${MCP_ISSUER}/token`,
          revocation_endpoint: `${MCP_ISSUER}/revoke`,
        });
      case `${MCP_ISSUER}/device`:
        return Response.json({
          device_code: "test-device",
          user_code: "TEST-CODE",
          verification_uri: `${MCP_ISSUER}/verify`,
          expires_in: 120,
          interval: 1,
        });
      case `${MCP_ISSUER}/token`: {
        const request = new Request(url.href, init);
        const form = new URLSearchParams(await request.clone().text());
        if (form.get("grant_type") === "urn:ietf:params:oauth:grant-type:device_code")
          return Response.json({
            token_type: "Bearer",
            access_token: "test-token-first-access",
            refresh_token: as.issueGrant({
              clientId: MCP_CLIENT_ID,
              subject: options.actor,
              resource: MCP_RESOURCE,
              scopes: ["read"],
            }),
            scope: "read",
          });
        return as.fetch(request);
      }
      default:
        return url.origin === MCP_ISSUER ? as.fetch(new Request(url.href, init)) : undefined;
    }
  }
  return { as, calls, transport };
}

/** `integrations.mcp` for the tracker server above. */
export const MCP_INTEGRATION = `    mcp:
      client_id_url: ${MCP_CLIENT_ID}
      servers:
        tracker:
          resource: ${MCP_RESOURCE}
          issuer: ${MCP_ISSUER}
          token_endpoint: ${MCP_ISSUER}/token
          revocation_endpoint: ${MCP_ISSUER}/revoke
          client_id: ${MCP_CLIENT_ID}
          scopes: [read]
`;

/** WhoIs for the one person on the fake tailnet, after factory-net's golden (whois-user.json). */
export const TAILNET_PERSON = { kind: "tailnet", id: "2", login: "alice" } as const;
const TAILNET_ADDR = "100.64.0.1:1234";
export const TAILNET_HOST = "coord.tail1234.ts.net";

/** factory-net's node API and data plane, faked: exposures are recorded, never served. */
export function fakeTailnet() {
  const exposed = new Map<number, string>();
  const net: NonNullable<ServeWorkersRuntime["net"]> = {
    async whois() {
      return {
        ok: true as const,
        value: {
          kind: "user" as const,
          node: { id: "n2", name: "laptop", hostName: "laptop", tailscaleIPs: ["100.64.0.1"] },
          capMap: {},
          user: { id: TAILNET_PERSON.id, loginName: TAILNET_PERSON.login, displayName: "Alice" },
          tags: [] as [],
        },
      };
    },
    async status() {
      return {
        ok: true as const,
        value: {
          backendState: "Running",
          version: "test",
          tailscaleVersion: "test",
          controlURL: "https://control.example",
          self: {
            id: "n1",
            dnsName: `${TAILNET_HOST}.`,
            hostName: "coord",
            tailscaleIPs: ["100.64.0.9"],
            tags: [],
            online: true,
          },
          peers: [],
          certDomains: [],
          health: [],
          exposed: [],
        },
      };
    },
    async expose(request) {
      exposed.set(request.port, request.target);
      return {
        ok: true as const,
        value: { port: request.port, target: request.target, tls: "none" },
      };
    },
    async unexpose(port) {
      exposed.delete(port);
      return { ok: true as const, value: undefined };
    },
  };
  const dataPlane: DataPlane = {
    start: async () => ({ ok: true, value: undefined }) as never,
    stop: async () => ({ ok: true, value: undefined }) as never,
    installGrant: async () => ({ ok: true, value: undefined }) as never,
    renewGrant: async () => ({ ok: true, value: undefined }) as never,
    revokeGrant: async () => ({ ok: true, value: undefined }) as never,
  };
  /** A request to the listener exposed on tailnet `port`, from the person's laptop. */
  async function request(
    port: number,
    method: string,
    path: string,
    init: { headers?: Record<string, string>; body?: string } = {},
  ) {
    const target = exposed.get(port);
    if (!target) throw new Error(`nothing is exposed on tailnet port ${port}`);
    const host = port === 80 ? TAILNET_HOST : `${TAILNET_HOST}:${port}`;
    const r = await send({
      socketPath: target.replace(/^unix:/, ""),
      method,
      path,
      headers: {
        host,
        origin: `http://${host}`,
        [REMOTE_ADDR_HEADER]: TAILNET_ADDR,
        ...init.headers,
      },
      ...(init.body === undefined ? {} : { body: new TextEncoder().encode(init.body) }),
      timeoutMs: 15_000,
    });
    if (!r.ok) throw new Error(r.error.message);
    return { status: r.value.status, text: new TextDecoder().decode(r.value.body) };
  }
  return { net, dataPlane, exposed, request };
}

/** A Sentry issue alert that happened now, signed with `secret`. */
export function sentryDelivery(secret: string, title = "Checkout failed", issue = "5001") {
  const payload = {
    action: "triggered",
    data: {
      event: {
        event_id: `${issue.padStart(4, "0")}${"0".repeat(28)}`,
        issue_id: issue,
        project: 42,
        datetime: new Date().toISOString(),
        title,
        message: "Payment service timed out",
        web_url: `https://sentry.example/issues/${issue}/`,
      },
      triggered_rule: "Checkout errors",
    },
  };
  const body = JSON.stringify(payload);
  return {
    body,
    headers: {
      "content-type": "application/json",
      "sentry-hook-resource": "event_alert",
      "sentry-hook-signature": createHmac("sha256", secret).update(body).digest("hex"),
    },
  };
}
