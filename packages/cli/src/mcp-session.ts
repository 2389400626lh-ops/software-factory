import { createReadStream } from "node:fs";
import { type FileHandle, open, readFile, unlink } from "node:fs/promises";
import { resolve } from "node:path";
import {
  type FactoryMcpSessionRequest,
  type FactoryMcpSessionRevoke,
  TEAM_API_ROUTES,
} from "@agentrail/contracts";
import { canonicalMcpOrigin, sessionRequest, sessionResponseFor } from "@agentrail/factory-mcp";
import { createNetClient } from "@agentrail/net";
import type { Outcome } from "./main.ts";
import { readDeviceProfile } from "./node.ts";
import type { OwnerResult } from "./team-client.ts";
import { DEFAULT_PORT } from "./up-args.ts";
import { findFactoryNet } from "./up-git-proxy.ts";

const channelUsage = "[--state-dir <team-dir> | --port <solo-port>]";
export const MCP_SESSION_USAGE = [
  `factory mcp session --run <id> (--write <new-config-file> | --token-only) [--scopes <scope,...>] [--ttl <seconds>] [--public-origin <https-origin> --peer-transport <https|tailnet> --peer-key <id>] ${channelUsage}`,
  "factory mcp connect --session-file <handoff> --public-origin <https-origin> --write <local-config> (--state-dir <device> --data-origin <https-origin> | --tailnet-socket <socket> --relay <loopback-origin>)",
  `factory mcp session --revoke [--token-file <file>] ${channelUsage} (default input: stdin)`,
].join("\n  ");

type Channel = { stateDir?: string; port?: number; publicOrigin?: string };
export type McpSessionArgs = Channel &
  (
    | { kind: "write"; request: FactoryMcpSessionRequest; path: string }
    | { kind: "token-only"; request: FactoryMcpSessionRequest }
    | {
        kind: "connect";
        sessionFile: string;
        origin: string;
        path: string;
        link:
          | { kind: "https"; dir: string; data: string }
          | { kind: "tailnet"; socket: string; relay: string };
      }
    | { kind: "revoke"; tokenFile?: string }
  );

export function parseMcpSession(argv: readonly string[]) {
  if (argv.includes("--help") || argv.includes("-h")) return { command: "help" } as const;
  const invalid = { command: "error", message: MCP_SESSION_USAGE } as const;
  if (argv[0] === "connect") {
    const flags = new Map<string, string>();
    for (let i = 1; i < argv.length; i += 2) {
      const name = argv[i],
        v = argv[i + 1];
      if (
        !name ||
        ![
          "--session-file",
          "--public-origin",
          "--write",
          "--state-dir",
          "--data-origin",
          "--tailnet-socket",
          "--relay",
        ].includes(name) ||
        flags.has(name) ||
        !v ||
        v.startsWith("-")
      )
        return invalid;
      flags.set(name, v);
    }
    const sessionFile = flags.get("--session-file"),
      origin = flags.get("--public-origin"),
      path = flags.get("--write"),
      dir = flags.get("--state-dir"),
      data = flags.get("--data-origin"),
      socket = flags.get("--tailnet-socket"),
      relay = flags.get("--relay");
    if (!sessionFile || !origin || !path) return invalid;
    const link =
      dir && data && !socket && !relay
        ? { kind: "https" as const, dir, data }
        : socket && relay && !dir && !data
          ? { kind: "tailnet" as const, socket, relay }
          : undefined;
    if (!link) return invalid;
    try {
      canonicalMcpOrigin(origin);
      if (link.kind === "https") canonicalMcpOrigin(link.data);
    } catch {
      return invalid;
    }
    return {
      command: "mcp-session" as const,
      args: { kind: "connect" as const, sessionFile, origin, path, link },
    };
  }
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
      ![
        "--run",
        "--scopes",
        "--ttl",
        "--write",
        "--token-file",
        "--state-dir",
        "--port",
        "--peer-transport",
        "--peer-key",
        "--public-origin",
      ].includes(flag) ||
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
  const transport = flags.get("--peer-transport"),
    key = flags.get("--peer-key"),
    publicOrigin = flags.get("--public-origin");
  if (transport || key || publicOrigin) {
    if (
      (transport !== "https" && transport !== "tailnet") ||
      !key ||
      !publicOrigin ||
      !stateDir ||
      !flags.has("--write") ||
      flags.has("--revoke")
    )
      return invalid;
    try {
      if (canonicalMcpOrigin(publicOrigin) !== publicOrigin) return invalid;
    } catch {
      return invalid;
    }
  }
  const channel = {
    ...(publicOrigin && { publicOrigin }),
    ...(stateDir && { stateDir }),
    ...(port && { port }),
  };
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
    ...(key && (transport === "https" || transport === "tailnet") && { peer: { transport, key } }),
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
  if (args.kind === "connect") return connectSession(args, cwd);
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
    const parsed = sessionResponseFor(args.publicOrigin ? [args.publicOrigin] : []).safeParse(
      response.value.body,
    );
    if (!parsed.success || (args.publicOrigin && parsed.data.url !== args.publicOrigin + "/mcp"))
      return failure("Factory MCP returned an invalid session.");
    const session = parsed.data;
    if (!file) return success(`${session.token}\n`);
    const factory = {
      type: "http",
      url: session.url,
      headers: { Authorization: `Bearer ${session.token}` },
    };
    try {
      await file.chmod(0o600);
      await file.writeFile(
        `${JSON.stringify(args.publicOrigin ? session : { mcpServers: { factory } }, null, 2)}\n`,
      );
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

async function connectSession(
  args: Extract<McpSessionArgs, { kind: "connect" }>,
  cwd: string,
): Promise<Outcome> {
  const stopped = Promise.withResolvers<void>();
  const stop = () => stopped.resolve();
  process.once("SIGTERM", stop);
  process.once("SIGINT", stop);
  let adapter:
    | { url: string; token: string; expiresAt: string; close(): Promise<void> }
    | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const { openFactoryHttpsAdapter, openFactoryTailnetAdapter } = await import(
      "./up-factory-mcp.ts"
    );
    const { origin, link } = args;
    const session = sessionResponseFor([origin]).parse(
      JSON.parse(await readFile(resolve(cwd, args.sessionFile), "utf8")),
    );
    if (new URL(session.url).origin !== origin)
      return failure("The handoff does not match the configured origin.");
    if (link.kind === "tailnet")
      adapter = await openFactoryTailnetAdapter({
        session,
        origin,
        net: createNetClient({ socketPath: resolve(cwd, link.socket) }),
        relayOrigin: link.relay,
      });
    else {
      const stateDir = resolve(cwd, link.dir);
      const profile = await readDeviceProfile(stateDir);
      const binary = findFactoryNet(process.env);
      if (!binary) return failure("factory-net is required on the device.");
      const caFile = process.env.FACTORY_CA_FILE;
      adapter = await openFactoryHttpsAdapter({
        session,
        origin,
        stateDir,
        node: profile.node,
        dataOrigin: link.data,
        binary,
        ...(caFile && { caFile, ca: await readFile(caFile) }),
      });
    }
    const path = resolve(cwd, args.path);
    const file = await open(path, "wx", 0o600);
    try {
      await file.writeFile(
        JSON.stringify(
          {
            mcpServers: {
              factory: {
                type: "http",
                url: adapter.url,
                headers: { Authorization: "Bearer " + adapter.token },
              },
            },
          },
          null,
          2,
        ) + "\n",
      );
      await file.sync();
    } catch (e) {
      await unlink(path);
      throw e;
    } finally {
      await file.close();
    }
    timer = setTimeout(stop, Math.max(0, Date.parse(adapter.expiresAt) - Date.now()));
    await stopped.promise;
    return success("Factory MCP adapter closed.\n");
  } catch {
    return failure(
      "Unable to start the Factory MCP adapter. Check the session file, transport and output path.",
    );
  } finally {
    clearTimeout(timer);
    process.off("SIGTERM", stop);
    process.off("SIGINT", stop);
    await adapter?.close();
  }
}
