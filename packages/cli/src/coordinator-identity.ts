/**
 * Who a team's coordinator is (ADR-0018), and where its sockets are.
 *
 * - **The identity** core binds a store to is `{ coordinator, key }`. Once bound, an engine started
 *   under any other identity, or under none, may not write the store, so a store copied to a
 *   second machine is not a second coordinator.
 *   - `coordinator` is this node's id. It is chosen once (`--node`, else the host name) and kept in
 *     `coordinator.json` in the state directory, so a restart names the same node.
 *   - `key` names the machine, not the state directory: it is computed at every start from the
 *     machine's own id (`/etc/machine-id` on Linux, `IOPlatformUUID` on macOS) and the user, and
 *     never stored beside the store. A state directory copied to another machine computes another
 *     key there, and core refuses it.
 * - **The sockets** live in the 0700 state directory, found the way `factory up` finds it
 *   (`--state-dir`, else the default): `sync.sock` serves the sync and worker routes (ADR-0013),
 *   `owner.sock` is the owner's socket that the server listens on in team mode and replica mode
 *   (ADR-0015, P2-21). Both are 0600.
 * - **What a worker on this machine reads** (`coordinator.json`, 0600): the coordinator's node id
 *   and its model proxy's loopback address, which a sandbox on this host reaches directly
 *   (ADR-0014, "On one host"). No secret is in it.
 */
import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { hostname, userInfo } from "node:os";
import { dirname, join } from "node:path";
import type { NodeId } from "@agentrail/contracts";

export const SYNC_SOCKET = "sync.sock";
export const OWNER_SOCKET = "owner.sock";
export const COORDINATOR_FILE = "coordinator.json";

/** macOS caps a Unix socket's path at 104 bytes (Linux at 108). */
export const MAX_SOCKET_PATH = 103;

export const syncSocketPath = (stateDir: string) => join(stateDir, SYNC_SOCKET);
export const ownerSocketPath = (stateDir: string) => join(stateDir, OWNER_SOCKET);

/** The identity core binds a team's store to (`EngineOptions.identity` in `@agentrail/core`). */
export type CoordinatorIdentity = { coordinator: NodeId; key: string };

/** What `coordinator.json` holds. */
export type CoordinatorInfo = {
  node: NodeId;
  /** The model proxy on this host's loopback, for workers on this machine. */
  modelProxy?: string;
};

const NODE_ID = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,62}$/;

export const isNodeId = (value: string) => NODE_ID.test(value);

/** A valid node id from a host name: `mini.local` → `mini.local`, `My Mac` → `My-Mac`. */
export function nodeIdFromHost(host: string): NodeId {
  const cleaned = host
    .replace(/[^A-Za-z0-9_.-]/g, "-")
    .replace(/^[^A-Za-z0-9]+/, "")
    .slice(0, 63)
    .replace(/[.-]+$/, "");
  return cleaned || "coordinator";
}

/** This machine's own id, where the OS keeps one, else its host name. */
function machineId(): string {
  for (const file of ["/etc/machine-id", "/var/lib/dbus/machine-id"]) {
    try {
      const id = readFileSync(file, "utf8").trim();
      if (id) return id;
    } catch {
      // Not Linux, or not there.
    }
  }
  if (process.platform === "darwin") {
    try {
      const out = execFileSync("ioreg", ["-rd1", "-c", "IOPlatformExpertDevice"], {
        encoding: "utf8",
        timeout: 5000,
      });
      const uuid = /"IOPlatformUUID"\s*=\s*"([^"]+)"/.exec(out)?.[1];
      if (uuid) return uuid;
    } catch {
      // ioreg unavailable: fall back to the host name.
    }
  }
  return hostname();
}

/** The key this machine's coordinator is bound by: the machine and the user, hashed. */
export function machineKey(): string {
  let user = String(process.getuid?.() ?? "");
  try {
    user = `${user}:${userInfo().username}`;
  } catch {
    // No passwd entry: the uid alone.
  }
  const digest = createHash("sha256").update(`${machineId()}\n${user}`).digest("hex");
  return `machine:${digest.slice(0, 32)}`;
}

function readInfo(file: string): CoordinatorInfo | undefined {
  if (!existsSync(file)) return undefined;
  const parsed = JSON.parse(readFileSync(file, "utf8")) as Partial<CoordinatorInfo>;
  if (typeof parsed.node !== "string" || !isNodeId(parsed.node))
    throw new Error(`${file} doesn't name a node id`);
  return {
    node: parsed.node,
    ...(typeof parsed.modelProxy === "string" ? { modelProxy: parsed.modelProxy } : {}),
  };
}

/** Writes `coordinator.json` whole: to a temporary name, then renamed, 0600. */
function writeInfo(file: string, info: CoordinatorInfo) {
  const temp = `${file}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  writeFileSync(temp, `${JSON.stringify(info, null, 2)}\n`, { mode: 0o600 });
  renameSync(temp, file);
}

/**
 * This coordinator's identity: its node id from `coordinator.json` (written on the first start,
 * from `node` or the host name), and the machine's key. `node` naming another id than the one
 * already kept is refused: core would refuse the store anyway, after binding nothing.
 */
export function coordinatorIdentity(
  stateDir: string,
  options: { node?: string; key?: () => string; host?: () => string } = {},
): { ok: true; value: CoordinatorIdentity & { created: boolean } } | { ok: false; error: string } {
  const file = join(stateDir, COORDINATOR_FILE);
  let kept: CoordinatorInfo | undefined;
  try {
    kept = readInfo(file);
  } catch (error) {
    return { ok: false, error: `can't read ${file}: ${(error as Error).message}` };
  }
  if (options.node !== undefined && !isNodeId(options.node))
    return { ok: false, error: `--node ${options.node} isn't a node id` };
  if (kept && options.node !== undefined && options.node !== kept.node)
    return {
      ok: false,
      error: `this state directory's coordinator is ${kept.node}, not ${options.node}: a team's coordinator keeps its node id for good (its store is bound to it)`,
    };
  const node = kept?.node ?? options.node ?? nodeIdFromHost((options.host ?? hostname)());
  if (!kept) writeInfo(file, { node });
  return {
    ok: true,
    value: { coordinator: node, key: (options.key ?? machineKey)(), created: !kept },
  };
}

/** Records the model proxy's address for workers on this machine, keeping the node id. */
export function publishCoordinatorInfo(stateDir: string, info: CoordinatorInfo) {
  writeInfo(join(stateDir, COORDINATOR_FILE), info);
}

/**
 * What a worker on this machine reads beside the coordinator's socket: the state directory that
 * holds `sync.sock` holds `coordinator.json` too.
 */
export function coordinatorInfoBeside(socketPath: string): CoordinatorInfo | undefined {
  try {
    return readInfo(join(dirname(socketPath), COORDINATOR_FILE));
  } catch {
    return undefined;
  }
}
