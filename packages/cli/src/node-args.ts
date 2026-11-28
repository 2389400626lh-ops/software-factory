export type NodeArgs = { stateDir?: string } & (
  | { kind: "join"; origin: string; token: string }
  | { kind: "forget"; node: string }
  | { kind: "retire" }
  | { kind: "token"; role: "worker" | "replica"; pools: string[]; tags?: string[] }
);
export const NODE_USAGE =
  "factory node join <https-origin> <token> | forget <node> | retire | token replica [pool ...] [--tag <tag>]... [--state-dir <dir>]";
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
  const [kind, first, second] = args;
  if (kind === "join" && first && second && args.length === 3)
    return { command: "node", args: { ...flags, kind, origin: first, token: second } };
  if (kind === "forget" && first && args.length === 2)
    return { command: "node", args: { ...flags, kind, node: first } };
  if (kind === "retire" && args.length === 1) return { command: "node", args: { ...flags, kind } };
  if (kind === "token" && first === "worker")
    return { command: "error", message: HTTPS_WORKER_TOKEN_REFUSAL };
  if (kind === "token" && first === "replica") {
    const pools: string[] = [];
    const tags: string[] = [];
    for (let i = 2; i < args.length; i++) {
      const arg = args[i];
      if (arg === "--tag") {
        const tag = args[++i];
        if (!tag || tag.startsWith("--")) return { command: "error", message: NODE_USAGE };
        tags.push(tag);
      } else if (arg) pools.push(arg);
    }
    return { command: "node", args: { ...flags, kind, role: first, pools, tags } };
  }
  return { command: "error", message: NODE_USAGE };
}
