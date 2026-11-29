/** Command-line options of `factory replica` (ADR-0013). */
import { isNodeId, type PeerAddress } from "@agentrail/sync";
import { commonFlag } from "./worker-args.ts";

export interface ReplicaArgs {
  /** The one coordinator this replica follows: `unix:<socket>`, or a tailnet `host[:port]`. */
  coordinator: PeerAddress;
  /** Where its copy of the log, its blob cache and its owner socket live (default `.factory-local/replica`). */
  stateDir?: string;
  /** Its node id over a Unix socket (default: kept in the state directory, from the host name). */
  node?: string;
  /** factory-net's API socket (`factory-net node`), to reach a tailnet coordinator. */
  tailnetSocket?: string;
  /**
   * After a `fork` or `ahead`: export the local log for inspection, empty it, and copy the
   * coordinator's log from the start. Blobs are kept.
   */
  rebuild: boolean;
  standby?: boolean;
  filteredSource?: string;
  /** Print one JSON line on stdout once the replica is copying. */
  readyJson?: boolean;
  /** The replica owner's directory user id (default: the OS user name). */
  owner?: string;
  /** The browser's loopback port for `factory login` sessions (default 7348). */
  port: number;
  /** The built web app (default: the installed web app or apps/web/dist). */
  webDir?: string;
}

export const DEFAULT_REPLICA_PORT = 7348;

export type ReplicaParsed =
  | { ok: true; args: ReplicaArgs }
  | { ok: false; message: string }
  | "help";

export function parseReplicaArgs(argv: readonly string[]): ReplicaParsed {
  const args: Partial<ReplicaArgs> = { rebuild: false, port: DEFAULT_REPLICA_PORT };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i] as string;
    const [flag, inline] = a.startsWith("--") && a.includes("=") ? a.split(/=(.*)/s) : [a];
    const value = () => (inline !== undefined ? inline : argv[++i]);
    const flagName = flag as string;
    const common = commonFlag(flagName, value, args);
    if (common !== "unknown") {
      if (common) return { ok: false, message: common };
      continue;
    }
    switch (flagName) {
      case "-h":
      case "--help":
        return "help";
      case "--filtered": {
        const node = value();
        if (!node || !isNodeId(node))
          return { ok: false, message: "--filtered needs the trusted coordinator node id" };
        args.filteredSource = node;
        break;
      }
      case "--standby":
        if (inline !== undefined) return { ok: false, message: "--standby takes no value" };
        args.standby = true;
        break;
      case "--rebuild":
        if (inline !== undefined) return { ok: false, message: "--rebuild takes no value" };
        args.rebuild = true;
        break;
      case "--ready-json":
        if (inline !== undefined) return { ok: false, message: "--ready-json takes no value" };
        args.readyJson = true;
        break;
      case "--owner": {
        const v = value();
        if (!v || !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,62}$/.test(v))
          return { ok: false, message: "--owner needs your directory user id" };
        args.owner = v;
        break;
      }
      case "--port": {
        const v = value();
        if (v === undefined || !/^\d{1,5}$/.test(v) || Number(v) > 65535)
          return {
            ok: false,
            message: "--port needs a number from 0 to 65535 (0 picks a free port)",
          };
        args.port = Number(v);
        break;
      }
      case "--web-dir": {
        const v = value();
        if (!v) return { ok: false, message: "--web-dir needs a directory" };
        args.webDir = v;
        break;
      }
      default:
        return {
          ok: false,
          message: a.startsWith("-") ? `unknown option: ${a}` : `unexpected argument: ${a}`,
        };
    }
  }
  if (!args.coordinator)
    return { ok: false, message: "name the coordinator: --coordinator unix:<socket> or <host>" };
  if (
    args.filteredSource &&
    (args.standby || args.rebuild || args.coordinator.transport !== "https")
  )
    return {
      ok: false,
      message:
        "Filtered replication requires a joined HTTPS device and a dedicated fixed-view store",
    };
  const tailnet = args.coordinator.transport === "tailnet";
  if (tailnet && !args.tailnetSocket)
    return {
      ok: false,
      message: "a tailnet coordinator is reached through factory-net: pass --tailnet-socket <path>",
    };
  if (!tailnet && args.tailnetSocket)
    return { ok: false, message: "--tailnet-socket is for a tailnet coordinator" };
  if (args.coordinator.transport === "https" && args.node)
    return {
      ok: false,
      message: "an https:// coordinator knows this device by the node id it joined with",
    };
  if (tailnet && args.node)
    return {
      ok: false,
      message: "on the tailnet a replica's node id is its tailnet host name; --node is for unix:",
    };
  return { ok: true, args: args as ReplicaArgs };
}

export const REPLICA_USAGE_LINE =
  "factory replica --coordinator <unix:<socket> | host[:port] | https://origin> [--rebuild] [--standby | --filtered <coordinator-id>] [--owner <id>] [--port <n>] [--state-dir <dir>] [--node <id>] [--tailnet-socket <path>] [--web-dir <dir>] [--ready-json]";

export const REPLICA_USAGE = `replica   Keep a read-only copy of a team coordinator's log on this machine, to browse it
          offline. Only a maintainer's or an admin's machine, or a tagged replica node, is
          granted one: a replica holds the whole log, restricted data included. It writes
          nothing the coordinator sees, and serves only its owner (the owner socket in its
          state directory, and factory login sessions). Stop it with Ctrl+C.

replica options:
  --coordinator <addr>  The coordinator: unix:<state dir>/sync.sock on the same machine, its
                     tailnet host name (with --tailnet-socket), or its https:// origin for a
                     device joined with factory node join (with the same --state-dir).
  --standby          Pin the complete copy for the installation appointed in FACTORY_OPERATOR_INVENTORY.
  --rebuild          After the replica stopped on a fork (a coordinator restored from a copy):
                     export the local log for inspection, then copy the coordinator's log from
                     the start. Cached blobs are kept.
  --owner <id>       Your directory user id: whom the owner socket and factory login
                     sessions act as (default: your OS user name).
  --port <n>         The browser's port on 127.0.0.1, for factory login sessions (default
                     ${DEFAULT_REPLICA_PORT}; 0 picks a free port). Loopback alone proves nothing.
  --state-dir <dir>  Its copy of the log, blob cache and owner socket (default
                     .factory-local/replica).
  --web-dir <dir>    The built web app (default: the installed web app or apps/web/dist).
  --node <id>        Its node id on a Unix socket (default: from the host name, kept in the
                     state directory). On the tailnet it is the tailnet host name.
  --tailnet-socket <path>
                     factory-net's API socket, to reach a tailnet coordinator.
  --ready-json       Once started, print {"event":"ready","node":…,"store":…} on stdout.
`;
