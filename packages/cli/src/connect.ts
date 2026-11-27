import { lstat } from "node:fs/promises";
import { request } from "node:http";
import { createInterface } from "node:readline";

export const CONNECT_USAGE = "factory connect <server> [--team] [--device] [--socket <path>]";
export interface ConnectArgs {
  server: string;
  team: boolean;
  device: boolean;
  socket?: string;
}

export function parseConnect(args: readonly string[]) {
  if (args.includes("--help") || args.includes("-h")) return { command: "help" } as const;
  let server: string | undefined;
  let team = false;
  let device = false;
  let socket: string | undefined;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--team") team = true;
    else if (arg === "--device") device = true;
    else if (arg === "--socket" && args[i + 1] && !args[i + 1]?.startsWith("-")) socket = args[++i];
    else if (!server && arg && /^[a-z][a-z0-9-]{0,62}$/.test(arg)) server = arg;
    else return { command: "error", message: CONNECT_USAGE } as const;
  }
  if (!server) return { command: "error", message: CONNECT_USAGE } as const;
  const result: ConnectArgs = { server, team, device, ...(socket && { socket }) };
  return { command: "connect", args: result } as const;
}

export async function connectCommand(
  args: ConnectArgs,
  socketPath: string,
  out: (text: string) => void,
  err: (text: string) => void,
): Promise<number> {
  try {
    const path = args.socket ?? socketPath;
    const stat = await lstat(path);
    if (!stat.isSocket() || (process.getuid && stat.uid !== process.getuid())) {
      err("Expected a Unix socket owned by the current user.");
      return 1;
    }
    const req = request({
      socketPath: path,
      headers: { host: "localhost", origin: "http://localhost", accept: "application/x-ndjson" },
      method: "POST",
      signal: AbortSignal.timeout(615_000),
      path: `/api/v0/connections/${args.server}/${args.team ? "team" : "own"}/${args.device ? "device" : "browser"}`,
    });
    const response = await new Promise<import("node:http").IncomingMessage>((resolve, reject) => {
      req.once("error", reject);
      req.once("response", resolve);
      req.end();
    });
    try {
      if (response.statusCode !== 200) {
        err(
          response.statusCode === 403
            ? "Permission denied for this connection."
            : "Connection endpoint or server unavailable.",
        );
        return 1;
      }
      for await (const line of createInterface({ input: response, crlfDelay: Infinity })) {
        const event = JSON.parse(line);
        if (event.connected === true) {
          out(`Connected ${args.server}.`);
          return 0;
        }
        if (typeof event.error === "string") {
          err(event.error);
          return 1;
        }
        if (typeof event.prompt?.url !== "string") break;
        out(
          `Open ${event.prompt.url}${event.prompt.userCode ? ` and enter ${event.prompt.userCode}` : ""}`,
        );
      }
      err("Connection ended before completion.");
    } finally {
      response.destroy();
    }
  } catch {
    err(
      "Could not reach the factory connection service. Check factory up and the owner socket path.",
    );
  }
  return 1;
}
