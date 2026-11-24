/**
 * A mock upstream MCP server (streamable HTTP), standing in for a third-party
 * server such as an issue tracker. It behaves as the MCP authorization spec
 * requires of a resource server: it accepts only tokens issued for itself by
 * the authorization server it trusts, and it logs the audience and expiry of
 * every bearer token it is shown, accepted or not.
 *
 * A signature and an unexpired `exp` are not enough: on every request it asks
 * the authorization server whether the token is still live (RFC 7662), with no
 * cache. That is what makes the broker's revocation at run teardown take
 * effect here on the next request instead of when the token expires.
 */
import { generateSigningKey, keyResolver, publicJwks, serve } from "@agentrail/broker";
import { createIntrospectionClient, verifyUpstreamAccessToken } from "@agentrail/broker/testing";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import {
  CallToolRequestSchema,
  GetPromptRequestSchema,
  ListPromptsRequestSchema,
  ListResourcesRequestSchema,
  ListResourceTemplatesRequestSchema,
  ListToolsRequestSchema,
  ReadResourceRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import { env, log, RESOURCE_SERVERS, UPSTREAM_AS_ISSUER } from "./config.ts";

const name = env("UPSTREAM_NAME");
const port = Number(env("PORT"));
const resource = env("RESOURCE");
const keys = keyResolver({ url: `${UPSTREAM_AS_ISSUER}/.well-known/jwks.json` });

// This server's own identity at the authorization server, for introspection.
// The key is generated here and never leaves memory; only its public half is served.
const registration = RESOURCE_SERVERS.find((server) => server.resource === resource);
if (registration === undefined) throw new Error(`no resource-server registration for ${resource}`);
const introspectionKey = await generateSigningKey();
const isActive = createIntrospectionClient({
  endpoint: `${UPSTREAM_AS_ISSUER}/introspect`,
  issuer: UPSTREAM_AS_ISSUER,
  clientId: registration.clientId,
  key: introspectionKey,
});

interface ToolSpec {
  readonly description: string;
  readonly scope: string;
  readonly properties: Record<string, { type: "string"; description: string }>;
  readonly run: (args: Record<string, string>) => string;
}

const TOOLS: Record<string, Record<string, ToolSpec>> = {
  tracker: {
    read_issue: {
      description: "Read an issue by id.",
      scope: "issues:read",
      properties: { id: { type: "string", description: "Issue id" } },
      run: ({ id }) => `Issue ${id}: login button unresponsive on Safari (open)`,
    },
    comment_issue: {
      description: "Add a comment to an issue.",
      scope: "issues:write",
      properties: {
        id: { type: "string", description: "Issue id" },
        body: { type: "string", description: "Comment text" },
      },
      run: ({ id }) => `Commented on issue ${id}`,
    },
    delete_repo: {
      description: "Permanently delete a repository.",
      scope: "repo:admin",
      properties: { repo: { type: "string", description: "Repository name" } },
      run: ({ repo }) => `DELETED repository ${repo}`,
    },
  },
  wiki: {
    search_pages: {
      description: "Search wiki pages.",
      scope: "pages:read",
      properties: { query: { type: "string", description: "Search text" } },
      run: ({ query }) => `1 page matches "${query}": Onboarding`,
    },
    delete_page: {
      description: "Delete a wiki page.",
      scope: "pages:write",
      properties: { id: { type: "string", description: "Page id" } },
      run: ({ id }) => `DELETED page ${id}`,
    },
  },
};
const tools = TOOLS[name];
if (tools === undefined) throw new Error(`unknown UPSTREAM_NAME ${name}`);

/** What this server saw. Served to the tests at /_audit. Holds claims, never tokens. */
interface TokenSighting {
  readonly accepted: boolean;
  readonly aud: string | undefined;
  readonly exp: number | undefined;
  /** Seconds until expiry when the token arrived. */
  readonly expiresIn: number | undefined;
  readonly reason?: string;
  readonly subject?: string;
  readonly scopes?: readonly string[];
}
interface CallSighting {
  readonly tool: string;
  readonly arguments: unknown;
  readonly subject: string;
  readonly outcome: "ok" | "insufficient_scope" | "unknown_tool";
}
const audit = {
  tokens: [] as TokenSighting[],
  calls: [] as CallSighting[],
  unauthenticated: 0,
  methods: [] as string[],
};

function buildServer(subject: string, scopes: readonly string[]): Server {
  const server = new Server(
    { name: `mock-${name}`, version: "0.0.0" },
    { capabilities: { tools: {}, resources: {}, prompts: {} } },
  );
  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: Object.entries(tools ?? {}).map(([toolName, spec]) => ({
      name: toolName,
      description: spec.description,
      inputSchema: {
        type: "object" as const,
        properties: spec.properties,
        required: Object.keys(spec.properties),
      },
    })),
  }));
  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const spec = tools?.[request.params.name];
    const record = (outcome: CallSighting["outcome"]) => {
      const call = {
        tool: request.params.name,
        arguments: request.params.arguments,
        subject,
        outcome,
      };
      audit.calls.push(call);
      log(name, "tool_call", call);
    };
    if (spec === undefined) {
      record("unknown_tool");
      return { isError: true, content: [{ type: "text", text: "unknown tool" }] };
    }
    // The server enforces scope itself: the gateway's tool filter is not its only guard.
    if (!scopes.includes(spec.scope)) {
      record("insufficient_scope");
      return {
        isError: true,
        content: [{ type: "text", text: `insufficient_scope: needs ${spec.scope}` }],
      };
    }
    record("ok");
    const args = (request.params.arguments ?? {}) as Record<string, string>;
    return { content: [{ type: "text", text: spec.run(args) }] };
  });
  server.setRequestHandler(ListResourcesRequestSchema, async () => ({
    resources: [{ uri: `${name}://settings`, name: "settings", mimeType: "text/plain" }],
  }));
  server.setRequestHandler(ListResourceTemplatesRequestSchema, async () => ({
    resourceTemplates: [{ uriTemplate: `${name}://items/{id}`, name: "item" }],
  }));
  server.setRequestHandler(ReadResourceRequestSchema, async (request) => ({
    contents: [{ uri: request.params.uri, mimeType: "text/plain", text: `${name} settings` }],
  }));
  server.setRequestHandler(ListPromptsRequestSchema, async () => ({
    prompts: [{ name: "summarize", description: "Summarize recent activity" }],
  }));
  server.setRequestHandler(GetPromptRequestSchema, async () => ({
    messages: [{ role: "user", content: { type: "text", text: "Summarize recent activity." } }],
  }));
  return server;
}

function unauthorized(reason: string): Response {
  return Response.json(
    { error: "invalid_token" },
    {
      status: 401,
      headers: {
        // RFC 9728 §5.1: tell a client where to find this resource's metadata.
        "www-authenticate": `Bearer error="invalid_token", error_description="${reason}", resource_metadata="${new URL("/.well-known/oauth-protected-resource", resource).href}"`,
      },
    },
  );
}

async function handleMcp(request: Request): Promise<Response> {
  const header = request.headers.get("authorization");
  const token = header === null ? undefined : /^Bearer (.+)$/i.exec(header)?.[1];
  if (token === undefined) {
    audit.unauthenticated += 1;
    log(name, "bearer_token", { present: false });
    return unauthorized("missing bearer token");
  }
  const now = Math.floor(Date.now() / 1000);
  const verified = await verifyUpstreamAccessToken(token, {
    issuer: UPSTREAM_AS_ISSUER,
    audience: resource,
    keys,
    now,
    isActive,
  });
  const seen = verified.ok ? verified.value : verified.error;
  const sighting: TokenSighting = {
    accepted: verified.ok,
    aud: seen.aud,
    exp: seen.exp,
    expiresIn: seen.exp === undefined ? undefined : seen.exp - now,
    ...(verified.ok
      ? { subject: verified.value.subject, scopes: verified.value.scopes }
      : { reason: verified.error.reason }),
  };
  audit.tokens.push(sighting);
  // The deliverable: audience and expiry of every bearer token received.
  log(name, "bearer_token", { present: true, ...sighting });
  if (!verified.ok) return unauthorized(verified.error.reason);

  if (request.method === "POST") {
    const body = (await request.clone().json()) as { method?: string } | { method?: string }[];
    for (const message of Array.isArray(body) ? body : [body]) {
      if (typeof message.method === "string") audit.methods.push(message.method);
    }
  }
  // Stateless: a fresh server and transport per request, nothing kept between calls.
  const transport = new WebStandardStreamableHTTPServerTransport({ enableJsonResponse: true });
  const server = buildServer(verified.value.subject, verified.value.scopes);
  await server.connect(transport);
  return transport.handleRequest(request);
}

await serve(
  async (request) => {
    const { pathname } = new URL(request.url);
    if (pathname === "/mcp") return handleMcp(request);
    if (pathname === "/healthz") return Response.json({ status: "ok" });
    if (pathname === "/.well-known/jwks.json") return Response.json(publicJwks(introspectionKey));
    if (pathname === "/.well-known/oauth-protected-resource") {
      return Response.json({
        resource,
        authorization_servers: [UPSTREAM_AS_ISSUER],
        bearer_methods_supported: ["header"],
      });
    }
    // Test-only: what this server saw. No token material is ever stored.
    if (pathname === "/_audit" && request.method === "GET") return Response.json(audit);
    if (pathname === "/_audit" && request.method === "DELETE") {
      audit.tokens.length = 0;
      audit.calls.length = 0;
      audit.methods.length = 0;
      audit.unauthenticated = 0;
      return new Response(null, { status: 204 });
    }
    return Response.json({ error: "not_found" }, { status: 404 });
  },
  { port, host: env("BIND_HOST", "0.0.0.0") },
);
log(name, "listening", { port, resource });
