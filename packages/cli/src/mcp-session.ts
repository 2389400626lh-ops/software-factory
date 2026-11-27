import { type FactoryMcpSessionRequest, TEAM_API_ROUTES } from "@agentrail/contracts";
import { sessionRequest } from "@agentrail/factory-mcp";
import type { Outcome } from "./main.ts";
import type { OwnerResponse } from "./team-client.ts";
import { DEFAULT_PORT } from "./up-args.ts";

export const MCP_SESSION_USAGE =
  "factory mcp session --run <id> [--scopes <scope,...>] [--ttl <seconds>] [--state-dir <team-dir> | --port <solo-port>]";

export type McpSessionArgs = {
  request: FactoryMcpSessionRequest;
  stateDir?: string;
  port?: number;
};

export function parseMcpSession(argv: readonly string[]) {
  if (argv.includes("--help") || argv.includes("-h")) return { command: "help" } as const;
  const invalid = { command: "error", message: MCP_SESSION_USAGE } as const;
  if (argv[0] !== "session") return invalid;
  const flags = new Map<string, string>();
  for (let i = 1; i < argv.length; i += 2) {
    const flag = argv[i];
    const value = argv[i + 1];
    if (
      !flag ||
      !["--run", "--scopes", "--ttl", "--state-dir", "--port"].includes(flag) ||
      flags.has(flag) ||
      !value ||
      value.startsWith("-")
    )
      return invalid;
    flags.set(flag, value);
  }
  const runId = flags.get("--run");
  if (!runId) return invalid;
  const requested = flags.get("--scopes");
  const ttl = flags.get("--ttl");
  const request: FactoryMcpSessionRequest = {
    runId,
    ...(requested !== undefined && { scopes: requested.split(",").map((scope) => scope.trim()) }),
    ...(ttl !== undefined && { ttlSeconds: Number(ttl) }),
  };
  const port = flags.has("--port") ? Number(flags.get("--port")) : undefined;
  const stateDir = flags.get("--state-dir");
  if (
    !sessionRequest.safeParse(request).success ||
    (port !== undefined && (stateDir || !Number.isInteger(port) || port < 1 || port > 65535))
  )
    return invalid;
  return {
    command: "mcp-session",
    args: { request, ...(stateDir && { stateDir }), ...(port && { port }) },
  } as const;
}

const failure = (message: string): Outcome => ({ code: 1, stderr: `${message}\n`, stdout: "" });

async function postLoopback(port: number, body: FactoryMcpSessionRequest): Promise<OwnerResponse> {
  const origin = `http://127.0.0.1:${port}`;
  const response = await fetch(origin + TEAM_API_ROUTES.factoryMcpSessions, {
    method: "POST",
    redirect: "error",
    signal: AbortSignal.timeout(15_000),
    headers: { origin, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  if (response.status !== 201) {
    await response.body?.cancel();
    return { status: response.status, body: undefined };
  }
  return { status: response.status, body: await response.json() };
}

export async function mcpSessionCommand(args: McpSessionArgs, cwd: string): Promise<Outcome> {
  try {
    let response: OwnerResponse | undefined;
    if (args.port === undefined) {
      const { ownerSocketPath, postOwner } = await import("./team-client.ts");
      const owner = await postOwner(
        ownerSocketPath(cwd, args.stateDir),
        TEAM_API_ROUTES.factoryMcpSessions,
        args.request,
      );
      if (owner.ok) {
        // An uninitialized team coordinator has a socket, but issues grants on solo loopback.
        const { status, body } = owner.value;
        const solo =
          status === 403 &&
          typeof body === "object" &&
          body !== null &&
          "code" in body &&
          body.code === "role_required";
        if (args.stateDir || !solo) response = owner.value;
      } else if (args.stateDir || owner.error.kind !== "no_socket")
        return failure(owner.error.message);
    }
    response ??= await postLoopback(args.port ?? DEFAULT_PORT, args.request);
    if (response.status === 404)
      return failure("Factory MCP is unavailable or the run is unknown or finished.");
    if (response.status === 403)
      return failure(
        "Use the team's owner socket (--state-dir) or the solo coordinator's loopback port (--port).",
      );
    if (response.status !== 201)
      return failure(`Factory MCP refused the session request (HTTP ${response.status}).`);
    const body = response.body;
    if (
      typeof body !== "object" ||
      !body ||
      !("url" in body) ||
      typeof body.url !== "string" ||
      !("token" in body) ||
      typeof body.token !== "string" ||
      !/^[A-Za-z0-9_-]{43}$/.test(body.token)
    )
      return failure("Factory MCP returned an invalid session.");
    const endpoint = new URL(body.url);
    if (
      endpoint.protocol !== "http:" ||
      endpoint.hostname !== "127.0.0.1" ||
      `${endpoint.origin}/mcp` !== body.url
    )
      return failure("Factory MCP returned an invalid endpoint.");
    // Both substitutions have constrained alphabets. Print the bearer only in the configuration.
    return {
      code: 0,
      stdout: `claude mcp add --transport http factory '${body.url}' --header 'Authorization: Bearer ${body.token}'\n`,
      stderr: "",
    };
  } catch {
    return failure(
      "Could not obtain a Factory MCP session. Check the coordinator address and factory up.",
    );
  }
}
