export type NodeArgs = { stateDir?: string } & (
  | { kind: "join"; origin: string; token: string }
  | { kind: "forget"; node: string; coordinator?: string }
  | { kind: "retire" }
  | {
      kind: "token";
      role: "worker" | "replica" | "filtered_replica" | "mcp_client";
      userId?: string;
      pools: string[];
      tags?: string[];
      coordinator?: string;
    }
);
export const NODE_USAGE =
  "factory node join <https-origin> <token> | retire | forget <node> [--coordinator <origin>] | token <replica|worker|filtered_replica|mcp_client> [--user <id>] [pool ...] [--tag <tag>]... [--coordinator <origin>] [--state-dir <dir>]";
export const HTTPS_WORKER_TOKEN_REFUSAL =
  "HTTPS serves replicas only. Workers need the coordinator's data plane over the tailnet or a local Unix socket.";
export function parseNodeArgs(
  argv: string[],
):
  | { command: "node"; args: NodeArgs }
  | { command: "error"; message: string }
  | { command: "help" } {
  if (argv.includes("--help") || argv.includes("-h")) return { command: "help" };
  const flags: { stateDir?: string } = {};
  const args = [...argv];
  const i = args.indexOf("--state-dir");
  if (i >= 0) {
    const dir = args[i + 1];
    if (!dir) return { command: "error", message: NODE_USAGE };
    flags.stateDir = dir;
    args.splice(i, 2);
  }
  const admin = args[0] === "forget" || args[0] === "token";
  const at = args.indexOf("--coordinator");
  let coordinator: string | undefined;
  if (at >= 0) {
    coordinator = args[at + 1];
    if (!admin || !coordinator || coordinator.startsWith("-"))
      return { command: "error", message: NODE_USAGE };
    args.splice(at, 2);
  }
  const remote = coordinator === undefined ? {} : { coordinator };
  const [kind, first, second] = args;
  if (kind === "join" && first && second && args.length === 3)
    return { command: "node", args: { ...flags, kind, origin: first, token: second } };
  if (kind === "forget" && first && args.length === 2)
    return { command: "node", args: { ...flags, ...remote, kind, node: first } };
  if (kind === "retire" && args.length === 1) return { command: "node", args: { ...flags, kind } };
  if (
    kind === "token" &&
    (first === "replica" ||
      first === "worker" ||
      first === "filtered_replica" ||
      first === "mcp_client")
  ) {
    const pools: string[] = [];
    const tags: string[] = [];
    let userId: string | undefined;
    for (let i = 2; i < args.length; i++) {
      const arg = args[i];
      if (arg === "--user") {
        const user = args[++i];
        if (first !== "filtered_replica" || userId || !user || user.startsWith("-"))
          return { command: "error", message: NODE_USAGE };
        userId = user;
      } else if (arg === "--tag") {
        const tag = args[++i];
        if (!tag || tag.startsWith("--")) return { command: "error", message: NODE_USAGE };
        tags.push(tag);
      } else if (arg?.startsWith("-")) return { command: "error", message: NODE_USAGE };
      else if (arg) pools.push(arg);
    }
    if (first === "filtered_replica" && !userId) return { command: "error", message: NODE_USAGE };
    return {
      command: "node",
      args: { ...flags, ...remote, kind, role: first, pools, tags, ...(userId && { userId }) },
    };
  }
  return { command: "error", message: NODE_USAGE };
}
