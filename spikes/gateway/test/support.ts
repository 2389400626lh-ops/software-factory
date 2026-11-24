/**
 * Helpers for the end-to-end tests. The tests play two parts: the coordinator
 * (they hold its signing key and mint run tokens) and the agent (they speak
 * MCP to the gateway with nothing but a run token).
 */
import { spawnSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import {
  CLIENT_ASSERTION_TYPE,
  SIGNING_ALG,
  type SigningKey,
  signClientAssertion,
  TOKEN_EXCHANGE_GRANT,
} from "@agentrail/broker";
import { importPKCS8, type JSONWebKeySet } from "jose";
import { BROKER_ISSUER, GATEWAY_CLIENT_ID, HOST, KEY_FILES } from "../src/config.ts";

export interface RpcReply {
  readonly status: number;
  /** The JSON-RPC message in the reply, when there was one. */
  readonly message: JsonRpcMessage | undefined;
  /** The raw reply body. */
  readonly text: string;
  readonly headers: Headers;
  readonly sessionId: string | undefined;
}

export interface JsonRpcMessage {
  readonly jsonrpc?: string;
  readonly id?: number | string | null;
  readonly result?: Record<string, unknown>;
  readonly error?: { readonly code: number; readonly message: string };
}

export interface RpcOptions {
  readonly session?: string;
  readonly headers?: Record<string, string>;
}

/** Everything the "agent" was ever sent back. Scanned for leaked token material. */
export const transcript: string[] = [];

/** Sends one raw JSON-RPC message over streamable HTTP. */
export async function rpc(
  url: string,
  token: string | undefined,
  body: unknown,
  options: RpcOptions = {},
): Promise<RpcReply> {
  const headers: Record<string, string> = {
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
    ...options.headers,
  };
  if (token !== undefined) headers.authorization = `Bearer ${token}`;
  if (options.session !== undefined) headers["mcp-session-id"] = options.session;
  const response = await fetch(url, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(15_000),
  });
  const text = await response.text();
  const headerDump = [...response.headers].map(([name, value]) => `${name}: ${value}`).join("\n");
  transcript.push(`${headerDump}\n\n${text}`);
  return {
    status: response.status,
    message: parseMessage(text, response.headers.get("content-type")),
    text,
    headers: response.headers,
    sessionId: response.headers.get("mcp-session-id") ?? undefined,
  };
}

function parseMessage(text: string, contentType: string | null): JsonRpcMessage | undefined {
  try {
    if (contentType?.includes("text/event-stream")) {
      const data = text
        .split("\n")
        .filter((line) => line.startsWith("data:"))
        .map((line) => line.slice(5).trim())
        .join("");
      return data === "" ? undefined : (JSON.parse(data) as JsonRpcMessage);
    }
    const parsed: unknown = JSON.parse(text);
    return typeof parsed === "object" && parsed !== null ? (parsed as JsonRpcMessage) : undefined;
  } catch {
    return undefined;
  }
}

let nextId = 1;

export function request(method: string, params?: unknown) {
  nextId += 1;
  return { jsonrpc: "2.0", id: nextId, method, ...(params === undefined ? {} : { params }) };
}

export const INITIALIZE = {
  protocolVersion: "2025-06-18",
  capabilities: {},
  clientInfo: { name: "sf-p0-08-test-agent", version: "0.0.0" },
};

/** Opens an MCP session and returns its id. Throws if the gateway refuses. */
export async function openSession(token: string, url: string = HOST.gateway): Promise<string> {
  const reply = await rpc(url, token, request("initialize", INITIALIZE));
  if (reply.status !== 200 || reply.sessionId === undefined) {
    throw new Error(`initialize failed: ${reply.status} ${reply.text.slice(0, 200)}`);
  }
  await rpc(
    url,
    token,
    { jsonrpc: "2.0", method: "notifications/initialized" },
    { session: reply.sessionId },
  );
  return reply.sessionId;
}

export async function listTools(
  token: string,
  session: string,
  url: string = HOST.gateway,
): Promise<string[]> {
  const reply = await rpc(url, token, request("tools/list"), { session });
  const tools = reply.message?.result?.tools;
  if (!Array.isArray(tools)) {
    throw new Error(`tools/list failed: ${reply.status} ${reply.text.slice(0, 200)}`);
  }
  return tools.map((tool) => (tool as { name: string }).name).sort();
}

export function callTool(
  token: string | undefined,
  session: string | undefined,
  name: string,
  args: Record<string, unknown> = {},
  url: string = HOST.gateway,
): Promise<RpcReply> {
  return rpc(
    url,
    token,
    request("tools/call", { name, arguments: args }),
    session === undefined ? {} : { session },
  );
}

/** The text of a successful tool result, or undefined when the call did not succeed. */
export function toolText(reply: RpcReply): string | undefined {
  const result = reply.message?.result;
  if (reply.status !== 200 || result === undefined || result.isError === true) return undefined;
  const content = result.content;
  if (!Array.isArray(content)) return undefined;
  return content.map((item) => (item as { text?: string }).text ?? "").join("");
}

/** True when the reply is a refusal: an HTTP error or a JSON-RPC error, with no result. */
export function refused(reply: RpcReply): boolean {
  return reply.message?.result === undefined && (reply.status >= 400 || !!reply.message?.error);
}

export interface UpstreamAudit {
  readonly tokens: {
    readonly accepted: boolean;
    readonly aud?: string;
    readonly exp?: number;
    readonly expiresIn?: number;
    readonly reason?: string;
    readonly subject?: string;
    readonly scopes?: string[];
  }[];
  readonly calls: {
    readonly tool: string;
    readonly arguments: unknown;
    readonly subject: string;
    readonly outcome: string;
  }[];
  readonly unauthenticated: number;
  /** JSON-RPC methods that got past the upstream server's token check. */
  readonly methods: string[];
}

/** What a mock upstream server saw since the last reset. */
export async function upstreamAudit(server: "tracker" | "wiki"): Promise<UpstreamAudit> {
  return (await (await fetch(`${HOST[server]}/_audit`)).json()) as UpstreamAudit;
}

export async function resetUpstreamAudits(): Promise<void> {
  await Promise.all(
    (["tracker", "wiki"] as const).map((server) =>
      fetch(`${HOST[server]}/_audit`, { method: "DELETE" }),
    ),
  );
}

/** Re-encodes a JWT with changed header or payload fields and the original signature. */
export function tamper(
  jwt: string,
  change: { header?: Record<string, unknown>; payload?: Record<string, unknown> },
): string {
  const [header = "", payload = "", signature = ""] = jwt.split(".");
  const decode = (part: string) =>
    JSON.parse(atob(part.replaceAll("-", "+").replaceAll("_", "/"))) as Record<string, unknown>;
  const encode = (value: unknown) =>
    btoa(JSON.stringify(value)).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
  return [
    encode({ ...decode(header), ...change.header }),
    encode({ ...decode(payload), ...change.payload }),
    signature,
  ].join(".");
}

/** Matches anything shaped like a JWT or one of the simulator's refresh tokens. */
export const TOKEN_SHAPED =
  /eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]*|sim_rt_[0-9a-f]+/;

/**
 * The gateway's own client key, read from the file the gateway container is
 * handed. Holding it makes the test process a stand-in for a compromised
 * gateway: the one component that ever sees an upstream token.
 */
export async function loadGatewayClientKey(
  files: { pem: URL; jwks: URL } = {
    pem: KEY_FILES.gatewayClientPem,
    jwks: KEY_FILES.gatewayClientJwks,
  },
): Promise<SigningKey> {
  const { keys } = JSON.parse(await readFile(files.jwks, "utf8")) as JSONWebKeySet;
  const publicJwk = keys[0];
  if (publicJwk?.kid === undefined) throw new Error("gateway client JWKS has no key");
  const privateKey = await importPKCS8(await readFile(files.pem, "utf8"), SIGNING_ALG);
  return { kid: publicJwk.kid, alg: SIGNING_ALG, privateKey, publicJwk };
}

/**
 * Exchanges a run token at the broker the way the gateway does, and returns
 * the broker's reply. The reply can hold an upstream token, so it is
 * deliberately kept out of `transcript`: it is not something an agent is sent.
 */
export async function exchangeAsGateway(
  key: SigningKey,
  runToken: string,
  resource: string,
  clientId: string = GATEWAY_CLIENT_ID,
): Promise<{ status: number; body: Record<string, unknown> }> {
  const response = await fetch(`${HOST.broker}/token`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: TOKEN_EXCHANGE_GRANT,
      subject_token: runToken,
      subject_token_type: "urn:ietf:params:oauth:token-type:access_token",
      resource,
      client_id: clientId,
      client_assertion_type: CLIENT_ASSERTION_TYPE,
      client_assertion: await signClientAssertion(key, {
        clientId,
        audience: BROKER_ISSUER,
        now: Math.floor(Date.now() / 1000),
      }),
    }),
    signal: AbortSignal.timeout(15_000),
  });
  return { status: response.status, body: (await response.json()) as Record<string, unknown> };
}

/** Everything a container has logged (stdout and stderr) since `since`. */
export function containerLogs(container: string, since: Date): string {
  const result = spawnSync("docker", ["logs", "--since", since.toISOString(), container], {
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  if (result.status !== 0) throw new Error(`docker logs ${container} failed`);
  return `${result.stdout}\n${result.stderr}`;
}
