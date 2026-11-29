import { createHash, randomBytes, randomUUID } from "node:crypto";
import type { Actor, FactoryEvent } from "@agentrail/contracts";
import type { Command } from "@agentrail/core";
import { isReservedWriterId } from "@agentrail/core";
import type { AuthenticatedDirectoryCommand, DirectorySnapshot } from "./domain.ts";
import type { DirectoryAuthentication } from "./identity.ts";
import { directoryView } from "./view.ts";

type Joined = Extract<FactoryEvent, { type: "node.joined" }>["payload"];
type Retired = Extract<FactoryEvent, { type: "node.retired" }>["payload"];
type Binding = Pick<Joined, "node" | "key">;
export type DeviceGrant = Pick<Joined, "role" | "tags" | "pools" | "userId">;
export type DeviceRegistration = Joined & { inactive?: Retired["reason"] };
type NodeAdmin = {
  actor: Extract<Actor, { kind: "user" }>;
  authenticatedBy: DirectoryAuthentication;
};

export type DeviceCommand =
  | {
      kind: "join_node";
      binding: Joined;
      expires: number;
      authenticatedBy: DirectoryAuthentication;
    }
  | { kind: "forget_node"; node: string; authenticatedBy: DirectoryAuthentication }
  | { kind: "retire_node"; device: Binding };

export function decideDevice(
  directory: DirectorySnapshot | null,
  cmd: DeviceCommand,
  actor: Actor,
  now: number,
) {
  if (!directory) throw new DeviceRefusal("team directory required");
  const nodes = directory.nodes ?? [];
  if (cmd.kind === "retire_node") {
    const bound = nodes.find((n) => n.node === cmd.device.node && n.key === cmd.device.key);
    if (actor.kind !== "system" || actor.component !== "device" || !bound || bound.inactive)
      throw new DeviceRefusal("unknown or inactive device");
    return [
      { type: "node.retired", typeVersion: 1, payload: { ...cmd.device, reason: "retired" } },
    ];
  }
  if (
    actor.kind !== "user" ||
    !directoryView(directory).canActAs(cmd.authenticatedBy, actor, "nodes.manage")
  )
    throw new DeviceRefusal("nodes.manage required");
  if (cmd.kind === "forget_node") {
    const bound = nodes.find((n) => n.node === cmd.node && !n.inactive);
    if (!bound) throw new DeviceRefusal("unknown or inactive device");
    return [
      {
        type: "node.retired",
        typeVersion: 1,
        payload: { node: bound.node, key: bound.key, reason: "forgotten" },
      },
    ];
  }
  if (now >= cmd.expires) throw new DeviceRefusal("expired join token");
  // A fresh invitation can recover an enrollment whose response was lost. Its grant must match.
  if (isReservedWriterId(cmd.binding.node)) throw new DeviceRefusal("reserved writer id");
  if (
    cmd.binding.role === "filtered_replica" &&
    !directory.users.some((u) => u.id === cmd.binding.userId && u.status === "active")
  )
    throw new DeviceRefusal("filtered replica needs an active directory user");
  const prior = nodes.find((n) => n.key === cmd.binding.key);
  if (
    prior &&
    !prior.inactive &&
    prior.node === cmd.binding.node &&
    prior.role === cmd.binding.role &&
    prior.userId === cmd.binding.userId &&
    JSON.stringify(prior.pools) === JSON.stringify(cmd.binding.pools) &&
    JSON.stringify(prior.tags) === JSON.stringify(cmd.binding.tags)
  )
    return [];
  if (nodes.some((n) => n.key === cmd.binding.key || (n.node === cmd.binding.node && !n.inactive)))
    throw new DeviceRefusal("device key or node id already registered");
  return [{ type: "node.joined", typeVersion: 1, payload: cmd.binding }];
}

export class DeviceRefusal extends Error {
  override name = "DeviceRefusal";
}

/** Outstanding tokens belong to one coordinator incarnation. A restart invalidates them. */
export function deviceDirectory(
  engine: {
    projections(stream: string): Promise<{ directory: DirectorySnapshot | null }>;
    handle(cmd: Command<AuthenticatedDirectoryCommand>): Promise<{ ok: boolean }>;
  },
  now = Date.now,
) {
  type Invitation = { admin: NodeAdmin; grant: DeviceGrant; expires: number };
  const pending = new Map<string, Invitation>();
  const digest = (s: string) => createHash("sha256").update(s).digest("hex");
  const snapshot = async () => (await engine.projections("directory")).directory;
  async function record(actor: Actor, body: DeviceCommand) {
    const result = await engine.handle({ stream: "directory", key: randomUUID(), actor, body });
    if (!result.ok) throw new Error("coordinator could not record the node change");
  }
  return {
    async mint(admin: NodeAdmin, grant: DeviceGrant) {
      const d = await snapshot();
      if (!d || !directoryView(d).canActAs(admin.authenticatedBy, admin.actor, "nodes.manage"))
        throw new DeviceRefusal("nodes.manage required");
      const at = now();
      for (const [key, v] of pending) if (v.expires <= at) pending.delete(key);
      const token = randomBytes(32).toString("base64url");
      pending.set(digest(token), structuredClone({ admin, grant, expires: at + 300_000 }));
      return token;
    },
    async join(binding: Binding, token: string) {
      const id = digest(token);
      const invite = pending.get(id);
      pending.delete(id);
      if (!invite || invite.expires <= now())
        throw new DeviceRefusal("invalid or expired join token");
      await record(invite.admin.actor, {
        kind: "join_node",
        binding: { ...invite.grant, ...binding },
        expires: invite.expires,
        authenticatedBy: invite.admin.authenticatedBy,
      });
    },
    async grant(binding: Binding) {
      const node = (await snapshot())?.nodes?.find(
        (n) => n.node === binding.node && n.key === binding.key && !n.inactive,
      );
      if (node) return { role: node.role, pools: node.pools, tags: node.tags };
      return undefined;
    },
    forget(admin: NodeAdmin, node: string) {
      return record(admin.actor, {
        kind: "forget_node",
        node,
        authenticatedBy: admin.authenticatedBy,
      });
    },
    retire(device: Binding) {
      return record({ kind: "system", component: "device" }, { kind: "retire_node", device });
    },
  };
}
