import { createReadStream } from "node:fs";
import { type FileHandle, open, unlink } from "node:fs/promises";
import { resolve } from "node:path";
import {
  type FactoryMcpSessionRequest,
  type FactoryMcpSessionRevoke,
  TEAM_API_ROUTES,
} from "@agentrail/contracts";
import { sessionRequest, sessionResponse } from "@agentrail/factory-mcp";
import type { Outcome } from "./main.ts";
import type { OwnerResult } from "./team-client.ts";
import { DEFAULT_PORT } from "./up-args.ts";

const channelUsage = "[--state-dir <team-dir> | --port <solo-port>]";
export const MCP_SESSION_USAGE = [
  `factory mcp session --run <id> (--write <new-config-file> | --token-only) [--scopes <scope,...>] [--ttl <seconds>] ${channelUsage}`,
  `factory mcp session --revoke [--token-file <file>] ${channelUsage} (default input: stdin)`,
].join("\n  ");

type Channel = { stateDir?: string; port?: number };
export type McpSessionArgs = Channel &
  (
    | { kind: "write"; request: FactoryMcpSessionRequest; path: string }
    | { kind: "token-only"; request: FactoryMcpSessionRequest }
    | { kind: "revoke"; tokenFile?: string }
  );

export function parseMcpSession(argv: readonly string[]) {
  if (argv.includes("--help") || argv.includes("-h")) return { command: "help" } as const;
  const invalid = { command: "error", message: MCP_SESSION_USAGE } as const;
  if (argv[0] !== "session") return invalid;
  const flags = new Map<string, string>();
  for (let i = 1; i < argv.length; i++) {
    const flag = argv[i];
    if (!flag || flags.has(flag)) return invalid;
    if (flag === "--revoke" || flag === "--token-only") {
      flags.set(flag, "");
      continue;
    }
    const value = argv[++i];
    if (
      !["--run", "--scopes", "--ttl", "--write", "--token-file", "--state-dir", "--port"].includes(
        flag,
      ) ||
      !value ||
      value.startsWith("-")
    )
      return invalid;
    flags.set(flag, value);
  }
  const port = flags.has("--port") ? Number(flags.get("--port")) : undefined;
  const stateDir = flags.get("--state-dir");
  if (port !== undefined && (stateDir || !Number.isInteger(port) || port < 1 || port > 65535))
    return invalid;
  const channel = { ...(stateDir && { stateDir }), ...(port && { port }) };
  const write = flags.get("--write");
  const tokenFile = flags.get("--token-file");
  if (flags.has("--revoke")) {
    if (["--run", "--scopes", "--ttl", "--write", "--token-only"].some((key) => flags.has(key)))
      return invalid;
    return {
      command: "mcp-session",
      args: { ...channel, kind: "revoke", ...(tokenFile && { tokenFile }) },
    } as const;
  }
  const runId = flags.get("--run");
  if (!runId || tokenFile || Boolean(write) === flags.has("--token-only")) return invalid;
  const scopes = flags.get("--scopes");
  const ttl = flags.get("--ttl");
  const request: FactoryMcpSessionRequest = {
    runId,
    ...(scopes !== undefined && { scopes: scopes.split(",").map((scope) => scope.trim()) }),
    ...(ttl !== undefined && { ttlSeconds: Number(ttl) }),
  };
  if (!sessionRequest.safeParse(request).success) return invalid;
  const args: McpSessionArgs = write
    ? { ...channel, kind: "write", request, path: write }
    : { ...channel, kind: "token-only", request };
  return { command: "mcp-session", args } as const;
}

const failure = (message: string): Outcome => ({ code: 1, stderr: `${message}\n`, stdout: "" });
const success = (stdout: string): Outcome => ({ code: 0, stderr: "", stdout });
const bearer = /^[A-Za-z0-9_-]{43}$/;

async function post(
  args: Channel,
  cwd: string,
  route: string,
  body: FactoryMcpSessionRequest | FactoryMcpSessionRevoke,
): Promise<OwnerResult> {
  if (args.port === undefined) {
    const { ownerSocketPath, postOwner } = await import("./team-client.ts");
    const owner = await postOwner(ownerSocketPath(cwd, args.stateDir), route, body);
    if (owner.ok) {
      // An uninitialized team has a socket but takes session requests on solo loopback.
      const { status, body } = owner.value;
      const solo =
        status === 403 &&
        typeof body === "object" &&
        body !== null &&
        "code" in body &&
        body.code === "role_required";
      if (args.stateDir || !solo) return owner;
    } else if (args.stateDir || owner.error.kind !== "no_socket") return owner;
  }
  const origin = `http://127.0.0.1:${args.port ?? DEFAULT_PORT}`;
  const response = await fetch(origin + route, {
    method: "POST",
    redirect: "error",
    signal: AbortSignal.timeout(15_000),
    headers: { origin, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  let data: unknown;
  if (response.status === 201 || response.status === 422) data = await response.json();
  else await response.body?.cancel();
  return { ok: true, value: { status: response.status, body: data } };
}

function refused(status: number, body?: unknown): Outcome {
  if (
    status === 422 &&
    body &&
    typeof body === "object" &&
    "error" in body &&
    typeof body.error === "string"
  )
    return failure(body.error);
  if (status === 403)
    return failure(
      "Use the team's owner socket (--state-dir) or the solo coordinator's loopback port (--port).",
    );
  if (status === 404)
    return failure("Factory MCP is unavailable or the run is unknown or finished.");
  if (status === 409)
    return failure("Another session holds this run. Revoke it or wait for it to expire.");
  return failure(`Factory MCP refused the session request (HTTP ${status}).`);
}

async function readToken(path?: string): Promise<string | undefined> {
  if (!path && process.stdin.isTTY) return;
  const source = path ? createReadStream(path) : process.stdin;
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of source) {
    const buffer = Buffer.from(chunk);
    bytes += buffer.length;
    if (bytes > 16 * 1024) return;
    chunks.push(buffer);
  }
  const input = Buffer.concat(chunks).toString("utf8").trim();
  if (bearer.test(input)) return input;
  // Accept the config produced by --write as well as the raw output of --token-only.
  const header = JSON.parse(input)?.mcpServers?.factory?.headers?.Authorization;
  if (typeof header === "string") return /^Bearer ([A-Za-z0-9_-]{43})$/.exec(header)?.[1];
}

export async function mcpSessionCommand(args: McpSessionArgs, cwd: string): Promise<Outcome> {
  const revoke = (token: string) =>
    post(args, cwd, TEAM_API_ROUTES.factoryMcpSessionRevoke, { token });
  if (args.kind === "revoke") {
    const token = await readToken(args.tokenFile && resolve(cwd, args.tokenFile)).catch(
      () => undefined,
    );
    if (!token)
      return failure("Read a session token or Factory MCP config from a pipe or --token-file.");
    try {
      const response = await revoke(token);
      if (!response.ok) return failure(response.error.message);
      return response.value.status === 204 ? success("") : refused(response.value.status);
    } catch {
      return failure("Could not revoke the session. Check the coordinator address and factory up.");
    }
  }

  const path = args.kind === "write" ? resolve(cwd, args.path) : undefined;
  let file: FileHandle | undefined;
  if (path) {
    try {
      // Reserve the destination before issuing a grant. O_EXCL also refuses dangling symlinks.
      file = await open(path, "wx", 0o600);
    } catch {
      return failure(
        "Cannot create a new private MCP config at --write. Choose an unused writable path.",
      );
    }
  }
  let delivered = false;
  try {
    const response = await post(args, cwd, TEAM_API_ROUTES.factoryMcpSessions, args.request);
    if (!response.ok) return failure(response.error.message);
    if (response.value.status !== 201) return refused(response.value.status, response.value.body);
    const parsed = sessionResponse.safeParse(response.value.body);
    if (!parsed.success) return failure("Factory MCP returned an invalid session.");
    const session = parsed.data;
    if (!file) return success(`${session.token}\n`);
    const factory = {
      type: "http",
      url: session.url,
      headers: { Authorization: `Bearer ${session.token}` },
    };
    try {
      await file.chmod(0o600);
      await file.writeFile(`${JSON.stringify({ mcpServers: { factory } }, null, 2)}\n`);
      await file.sync();
      await file.close();
      delivered = true;
    } catch {
      const ended = await revoke(session.token).catch(() => undefined);
      return failure(
        ended?.ok && ended.value.status === 204
          ? "Could not write the MCP config. The grant was revoked."
          : "Could not write the MCP config or confirm revocation. The grant will expire at its TTL.",
      );
    }
    return success(`Endpoint ${session.url}\nExpires ${session.expiresAt}\n`);
  } catch {
    return failure(
      "Could not obtain a Factory MCP session. Check the coordinator address and factory up.",
    );
  } finally {
    if (file && path && !delivered) {
      await file.close().catch(() => undefined);
      await unlink(path).catch(() => undefined);
    }
  }
}
