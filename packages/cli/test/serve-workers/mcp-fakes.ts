/**
 * MCP stand-ins for P2-F48's tests, none calling a real service:
 *
 * - **The gateway** (`enforcingMcpGateway`): a container runtime for `wireMcp` whose "container"
 *   is a loopback server on the port the pinned agentgateway would publish, doing what its config
 *   (packages/mcp-gateway/src/config.ts) tells agentgateway to do: it verifies the run JWT against
 *   the coordinator's JWKS (issuer, audience, expiry), lists and calls only the tools the JWT's
 *   `allowed` names (as `<server>_<tool>`, `prefixMode: always`), and for every upstream call
 *   exchanges the JWT at the broker's token endpoint (RFC 8693, its client assertion signed with
 *   the gateway key), caching nothing (`cache: { maxEntries: 0 }`).
 * - **The MCP server** behind it (`trackerUpstream`): two tools, `list_issues` and `delete_issue`,
 *   answering only an access token the simulated authorization server issued and still holds.
 * - **A client** (`mcpCall`): one JSON-RPC request over HTTPS to a front named
 *   `gateway.factory.internal`, pinned to its certificate, as the Docker egress gateway sends it.
 */
import { request as httpsRequest } from "node:https";
import {
  CLIENT_ASSERTION_TYPE,
  JWT_TOKEN_TYPE,
  keyResolver,
  type SigningKey,
  serve,
  signClientAssertion,
  TOKEN_EXCHANGE_GRANT,
  verifyRunToken,
} from "../../../broker/src/index.ts";
import type { SimulatedAuthorizationServer } from "../../../broker/src/testing/index.ts";
import type { McpGateway } from "../../../sandbox/src/gateway.ts";
import type { McpGatewayRuntime } from "../../src/up-mcp-docker.ts";

const RUN_ISSUER = "https://coordinator.factory.internal";
const AUDIENCE = "https://gateway.factory.internal";
const BROKER_ISSUER = "https://broker.factory.internal";
const CLIENT_ID = "factory-mcp-gateway";

type Rpc = { jsonrpc?: string; id?: unknown; method?: string; params?: Record<string, unknown> };
type Upstream = (tool: string | undefined, accessToken: string) => Response | undefined;

/** An MCP server with two tools; `undefined` tool: `tools/list`. */
export function trackerUpstream(as: SimulatedAuthorizationServer) {
  const calls: string[] = [];
  const upstream: Upstream = (tool, accessToken) => {
    if (!as.isActive(accessToken)) return new Response(null, { status: 401 });
    if (tool === undefined)
      return Response.json({ tools: [{ name: "list_issues" }, { name: "delete_issue" }] });
    calls.push(tool);
    if (tool === "list_issues") return Response.json({ issues: [{ id: "TRK-1", title: "Flaky" }] });
    if (tool === "delete_issue") return Response.json({ deleted: true });
    return undefined;
  };
  return { upstream, calls };
}

const rpcResult = (id: unknown, result: unknown) => Response.json({ jsonrpc: "2.0", id, result });
const rpcError = (id: unknown, code: number, message: string) =>
  Response.json({ jsonrpc: "2.0", id, error: { code, message } });

/** A container runtime whose gateway enforces the run JWT as agentgateway's config does. */
export function enforcingMcpGateway(options: {
  gatewayKey: SigningKey;
  upstream: Upstream;
  /** Epoch seconds. */
  now?: () => number;
}) {
  const now = options.now ?? (() => Math.floor(Date.now() / 1000));
  const seen: { method: string; outcome: string }[] = [];
  let server: Awaited<ReturnType<typeof serve>> | undefined;
  const runtime: McpGatewayRuntime = {
    name: "sf-p2-f48-fake-gateway",
    network: "sf-p2-f48-fake-net",
    brokerHost: "127.0.0.1",
    docker: {
      async start(launch) {
        const config = launch.config.contents;
        const jwksUrl = /url: (http:\/\/\S+\/run-jwks\.json)/.exec(config)?.[1];
        const tokenHost = /host: (\S+)\n\s+path: \/token/.exec(config)?.[1];
        if (!jwksUrl || !tokenHost) throw new Error("the gateway config names no JWKS or broker");
        const keys = keyResolver({ url: jwksUrl, rotating: true });
        async function exchange(subjectToken: string, resource: string) {
          const assertion = await signClientAssertion(options.gatewayKey, {
            clientId: CLIENT_ID,
            audience: BROKER_ISSUER,
            now: now(),
          });
          const r = await fetch(`http://${tokenHost}/token`, {
            method: "POST",
            body: new URLSearchParams({
              grant_type: TOKEN_EXCHANGE_GRANT,
              client_id: CLIENT_ID,
              client_assertion_type: CLIENT_ASSERTION_TYPE,
              client_assertion: assertion,
              subject_token: subjectToken,
              subject_token_type: JWT_TOKEN_TYPE,
              resource,
            }),
          });
          const body = (await r.json().catch(() => ({}))) as { access_token?: string };
          return r.ok ? body.access_token : undefined;
        }
        server = await serve(
          async (request) => {
            const url = new URL(request.url);
            if (url.pathname !== "/mcp") return new Response(null, { status: 404 });
            const bearer = /^Bearer (\S+)$/.exec(request.headers.get("authorization") ?? "")?.[1];
            if (!bearer) return new Response(null, { status: 401 });
            const verified = await verifyRunToken(bearer, {
              keys,
              issuer: RUN_ISSUER,
              audience: AUDIENCE,
              now: now(),
            });
            if (!verified.ok) {
              seen.push({ method: "?", outcome: `jwt:${verified.error.code}` });
              return new Response(null, { status: 401 });
            }
            const allowed = verified.value.allowed;
            const rpc = (await request.json().catch(() => ({}))) as Rpc;
            const done = (outcome: string, response: Response) => {
              seen.push({ method: rpc.method ?? "?", outcome });
              return response;
            };
            if (rpc.method === "initialize")
              return done(
                "ok",
                rpcResult(rpc.id, {
                  protocolVersion: "2025-06-18",
                  capabilities: { tools: {} },
                  serverInfo: { name: "sf-p2-f48-fake-gateway", version: "0" },
                }),
              );
            if (rpc.method === "tools/list") {
              const tools: { name: string }[] = [];
              for (const [server, grant] of Object.entries(allowed)) {
                const access = await exchange(bearer, grant.resource);
                if (!access)
                  return done(
                    "exchange_refused",
                    rpcError(rpc.id, -32001, "upstream authorization failed"),
                  );
                const listed = options.upstream(undefined, access);
                if (!listed?.ok)
                  return done("upstream_refused", rpcError(rpc.id, -32002, "upstream failed"));
                const { tools: all } = (await listed.json()) as { tools: { name: string }[] };
                for (const tool of all)
                  if (grant.tools.includes(tool.name))
                    tools.push({ name: `${server}_${tool.name}` });
              }
              return done("ok", rpcResult(rpc.id, { tools }));
            }
            if (rpc.method === "tools/call") {
              const name = String(rpc.params?.name ?? "");
              const cut = name.indexOf("_");
              const server = name.slice(0, cut);
              const tool = name.slice(cut + 1);
              const grant = cut > 0 ? allowed[server] : undefined;
              // mcpAuthorization: the tool's target and name must be in `jwt.allowed`.
              if (!grant?.tools.includes(tool))
                return done("not_allowed", rpcError(rpc.id, -32602, `unknown tool: ${name}`));
              const access = await exchange(bearer, grant.resource);
              if (!access)
                return done(
                  "exchange_refused",
                  rpcError(rpc.id, -32001, "upstream authorization failed"),
                );
              const answer = options.upstream(tool, access);
              if (!answer?.ok)
                return done("upstream_refused", rpcError(rpc.id, -32002, "upstream failed"));
              return done(
                "ok",
                rpcResult(rpc.id, {
                  content: [{ type: "text", text: JSON.stringify(await answer.json()) }],
                }),
              );
            }
            return done("unknown", rpcError(rpc.id, -32601, "method not found"));
          },
          { port: launch.publish.port },
        );
        return "sf-p2-f48-fake-container";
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
      },
    },
  };
  return { runtime, seen };
}

export type McpAnswer = { status: number; body: unknown };

/** One JSON-RPC request to an MCP front over TLS pinned to `gateway`, with `token` as bearer. */
export function mcpCall(
  gateway: Pick<McpGateway, "port" | "serverName" | "caPem">,
  token: string | undefined,
  rpc: Rpc,
): Promise<McpAnswer> {
  return new Promise((resolve) => {
    const body = JSON.stringify({ jsonrpc: "2.0", id: 1, ...rpc });
    const outbound = httpsRequest(
      {
        hostname: "127.0.0.1",
        port: gateway.port,
        path: "/mcp",
        method: "POST",
        servername: gateway.serverName,
        ca: gateway.caPem,
        agent: false,
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          ...(token ? { authorization: `Bearer ${token}` } : {}),
        },
        signal: AbortSignal.timeout(15_000),
      },
      (response) => {
        let text = "";
        response.setEncoding("utf8").on("data", (chunk: string) => {
          text += chunk;
        });
        response.on("error", () => resolve({ status: 0, body: "response error" }));
        response.on("end", () => {
          let parsed: unknown = text;
          try {
            parsed = JSON.parse(text);
          } catch {
            // Not JSON (an empty refusal).
          }
          resolve({ status: response.statusCode ?? 0, body: parsed });
        });
      },
    );
    outbound.on("error", (error) => resolve({ status: 0, body: error.message.slice(0, 200) }));
    outbound.end(body);
  });
}
