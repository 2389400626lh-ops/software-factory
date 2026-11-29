import {
  type Directory,
  type DirectoryCommand,
  type DirectoryRefusal,
  type EventEnvelope,
  type FactoryEvent,
  type GithubIdentity,
  type Identity,
  type User,
  validate,
} from "@agentrail/contracts";
import type { Domain } from "@agentrail/core";
import {
  type DirectoryAuthentication,
  privileged,
  sameIdentity,
  stableSubject,
} from "./identity.ts";

import { type DeviceCommand, type DeviceRegistration, decideDevice } from "./nodes.ts";

export { type DeviceGrant, DeviceRefusal, deviceDirectory } from "./nodes.ts";

import { directoryView } from "./view.ts";

export type DirectorySnapshot = Directory & {
  nodes?: DeviceRegistration[];
  bindings: { id: string; identity: Identity; from: string; until?: string }[];
};
export type TeamCommand =
  | DirectoryCommand
  | {
      kind: "initialize";
      id: string;
      github: GithubIdentity & { id: number };
      displayName?: string;
    };
type DirectoryEvent = Extract<
  FactoryEvent,
  { type: `directory.${string}` | `user.${string}` | `group.${string}` | `node.${string}` }
>;
type ToFact<E> = E extends DirectoryEvent ? Pick<E, "type" | "payload" | "typeVersion"> : never;
type DirectoryFact = ToFact<DirectoryEvent>;
export type TeamRefusal = DirectoryRefusal | "role_required";
type Decision = { ok: true; facts: DirectoryFact[] } | { ok: false; error: TeamRefusal };
const refused = (error: TeamRefusal): Decision => ({ ok: false, error });
function emit(fact: DirectoryFact): Decision {
  return { ok: true, facts: [fact] };
}

export function decideDirectory(snapshot: DirectorySnapshot | null, cmd: TeamCommand): Decision {
  if (cmd.kind === "initialize") {
    if (snapshot) return refused("duplicate");
    if (!stableSubject(cmd.github)) return refused("unstable_identity");
    const user: User = {
      id: cmd.id,
      roles: ["admin"],
      status: "active",
      identities: [cmd.github],
      ...(cmd.displayName !== undefined && { displayName: cmd.displayName }),
    };
    return emit({
      type: "directory.initialized",
      typeVersion: 1,
      payload: { owner: cmd.id, user },
    });
  }
  if (!snapshot) return refused("unknown_user");
  const occupied = (i: Identity) =>
    snapshot.users.some((u) => u.identities.some((bound) => sameIdentity(i, bound)));
  if (cmd.kind === "add_user") {
    const identities = cmd.user.identities ?? [];
    if (privileged(cmd.user.roles) && identities.some((i) => !stableSubject(i)))
      return refused("unstable_identity");
    if (
      snapshot.users.some((u) => u.id === cmd.user.id) ||
      identities.some(
        (i, n) => occupied(i) || identities.slice(0, n).some((other) => sameIdentity(other, i)),
      )
    )
      return refused("duplicate");
    return emit({
      type: "user.added",
      typeVersion: 1,
      payload: { user: { ...cmd.user, identities, status: "active" } },
    });
  }
  if (cmd.kind === "put_group") {
    if (cmd.group.members.some((id) => !snapshot.users.some((u) => u.id === id)))
      return refused("unknown_member");
    return emit({ type: "group.put", typeVersion: 1, payload: { group: cmd.group } });
  }
  if (cmd.kind === "remove_group")
    return emit({ type: "group.removed", typeVersion: 1, payload: { id: cmd.id } });
  if (cmd.kind === "set_default_role") {
    if (cmd.role != null && cmd.role !== "viewer") return refused("role_required");
    return emit({
      type: "directory.default_role_set",
      typeVersion: 1,
      payload: { role: cmd.role ?? null },
    });
  }
  const { id } = cmd;
  const user = snapshot.users.find((u) => u.id === id);
  if (!user) return refused("unknown_user");
  const removesAdmin =
    cmd.kind === "deactivate_user" || (cmd.kind === "set_roles" && !cmd.roles.includes("admin"));
  if (
    removesAdmin &&
    !snapshot.users.some((u) => u.id !== id && u.status === "active" && u.roles.includes("admin"))
  )
    return refused("last_admin");
  switch (cmd.kind) {
    case "update_user":
      return emit({
        type: "user.updated",
        typeVersion: 1,
        payload: { id, displayName: cmd.displayName },
      });
    case "set_roles":
      if (privileged(cmd.roles) && user.identities.some((i) => !stableSubject(i)))
        return refused("unstable_identity");
      return emit({ type: "user.roles_set", typeVersion: 1, payload: { id, roles: cmd.roles } });
    case "deactivate_user":
      return emit({
        type: "user.deactivated",
        typeVersion: 1,
        payload: { id, reason: cmd.reason },
      });
    case "reactivate_user":
      if (user.status === "active") return refused("duplicate");
      return emit({ type: "user.reactivated", typeVersion: 1, payload: { id } });
    case "bind_identity":
      if (privileged(user.roles) && !stableSubject(cmd.identity))
        return refused("unstable_identity");
      if (occupied(cmd.identity)) return refused("duplicate");
      return emit({
        type: "user.identity_bound",
        typeVersion: 1,
        payload: { id, identity: cmd.identity, provedBy: "admin" },
      });
    case "unbind_identity": {
      const identity = user.identities.find((i) => sameIdentity(i, cmd.identity));
      return identity
        ? emit({ type: "user.identity_unbound", typeVersion: 1, payload: { id, identity } })
        : { ok: true, facts: [] };
    }
  }
}

export function foldDirectory(
  state: DirectorySnapshot | null,
  event: DirectoryFact,
  at: string,
): DirectorySnapshot {
  const binding = (id: string, identity: Identity) => ({ id, identity, from: at });
  if (event.type === "directory.initialized") {
    const { owner, user } = event.payload;
    return {
      owner,
      users: [user],
      groups: [],
      bindings: user.identities.map((i) => binding(user.id, i)),
    };
  }
  if (!state) throw new Error("Directory history must start with directory.initialized");
  const patch = (id: string, update: (u: User) => User) =>
    state.users.map((u) => (u.id === id ? update(u) : u));
  switch (event.type) {
    case "node.joined":
      return { ...state, nodes: [...(state.nodes ?? []), event.payload] };
    case "node.retired":
      return {
        ...state,
        nodes: (state.nodes ?? []).map((n) =>
          n.node === event.payload.node && n.key === event.payload.key
            ? { ...n, inactive: event.payload.reason }
            : n,
        ),
      };
    case "user.added": {
      const { user } = event.payload;
      return {
        ...state,
        users: [...state.users, user],
        bindings: [...state.bindings, ...user.identities.map((i) => binding(user.id, i))],
      };
    }
    case "user.updated":
      return {
        ...state,
        users: patch(event.payload.id, (u) => ({ ...u, displayName: event.payload.displayName })),
      };
    case "user.roles_set":
      return {
        ...state,
        users: patch(event.payload.id, (u) => ({ ...u, roles: event.payload.roles })),
      };
    case "user.deactivated":
    case "user.reactivated":
      return {
        ...state,
        users: patch(event.payload.id, (u) => ({
          ...u,
          status: event.type === "user.deactivated" ? "deactivated" : "active",
        })),
      };
    case "user.identity_bound": {
      const { id, identity } = event.payload;
      return {
        ...state,
        users: patch(id, (u) => ({ ...u, identities: [...u.identities, identity] })),
        bindings: [...state.bindings, binding(id, identity)],
      };
    }
    case "user.identity_unbound": {
      const { id, identity } = event.payload;
      return {
        ...state,
        users: patch(id, (u) => ({
          ...u,
          identities: u.identities.filter((i) => !sameIdentity(i, identity)),
        })),
        bindings: state.bindings.map((b) =>
          !b.until && b.id === id && sameIdentity(b.identity, identity) ? { ...b, until: at } : b,
        ),
      };
    }
    case "group.put":
      return {
        ...state,
        groups: [
          ...state.groups.filter((g) => g.id !== event.payload.group.id),
          event.payload.group,
        ],
      };
    case "group.removed":
      return { ...state, groups: state.groups.filter((g) => g.id !== event.payload.id) };
    case "directory.default_role_set": {
      const { defaultRole: _, ...rest } = state;
      return event.payload.role === "viewer" ? { ...rest, defaultRole: "viewer" } : rest;
    }
  }
}

export class DirectoryCommandError extends Error {
  readonly code: TeamRefusal | "role_required";
  constructor(code: DirectoryCommandError["code"]) {
    super(code);
    this.code = code;
  }
}

function directoryEvent(e: EventEnvelope) {
  return e.stream === "directory" && /^(directory|user|group|node)\./.test(e.type);
}

export type AuthenticatedDirectoryCommand =
  | (TeamCommand & {
      authenticatedBy: DirectoryAuthentication;
    })
  | DeviceCommand;

export function directoryDomain(): Domain<
  AuthenticatedDirectoryCommand,
  { directory: DirectorySnapshot | null }
> {
  return {
    projections: {
      directory: {
        initial: null,
        appliesTo: directoryEvent,
        reduce: (state, e) => foldDirectory(state, e as DirectoryEvent, e.occurredAt),
      },
    },
    accepts: (e) => directoryEvent(e) && validate("Event", e).ok,
    decide(command, { directory }, now) {
      const { actor, body } = command;
      if (body.kind === "join_node" || body.kind === "forget_node" || body.kind === "retire_node") {
        if (command.stream !== "directory") throw new DirectoryCommandError("role_required");
        return decideDevice(directory, body, actor, now);
      }
      if (
        command.stream !== "directory" ||
        actor.kind !== "user" ||
        !body.authenticatedBy ||
        !(body.kind === "initialize"
          ? body.authenticatedBy.kind === "owner_socket" && actor.id === body.id
          : directory &&
            directoryView(directory).canActAs(body.authenticatedBy, actor, "directory.manage"))
      )
        throw new DirectoryCommandError("role_required");
      const result = decideDirectory(directory, body);
      if (!result.ok) throw new DirectoryCommandError(result.error);
      return result.facts;
    },
  };
}
