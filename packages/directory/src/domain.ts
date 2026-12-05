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
  type ForgeGroup,
  type HostedAuthentication,
  privileged,
  sameForge,
  sameIdentity,
  stableSubject,
} from "./identity.ts";

import { type DeviceCommand, type DeviceRegistration, decideDevice } from "./nodes.ts";

export { type DeviceGrant, DeviceRefusal, deviceDirectory } from "./nodes.ts";

import { type HostedFact, validHostedFact } from "./hosted-facts.ts";

import type { DirectoryIdentity, HostedIdentity } from "./identity.ts";
import type { OrgFact, TeamOrgState } from "./org.ts";
import {
  jitGrant,
  type LoginResult,
  type LoginSession,
  linkSsoIdentity,
  mergeSsoUsers,
  provisionSso,
  type SsoProof,
} from "./sso.ts";
import { directoryView } from "./view.ts";

export type DirectorySnapshot = Directory & {
  jitGrants?: Record<string, { checkedAt: number; expiresAt: number } | null>;
  nodes?: DeviceRegistration[];
  forgeGroups?: ForgeGroup[];
  org?: TeamOrgState;
  merged?: { from: string; into: string }[];
  sessionEpochs?: Record<string, number>;
  bindings: { id: string; identity: DirectoryIdentity; from: string; until?: string }[];
};
export type TeamCommand =
  | DirectoryCommand
  | { kind: "set_forge_group"; mapping: ForgeGroup }
  | { kind: "initialize"; id: string; identity: HostedIdentity; displayName?: string }
  | {
      kind: "bind_hosted_identity" | "unbind_hosted_identity";
      id: string;
      identity: HostedIdentity;
    }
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
export type DirectoryFact = ToFact<DirectoryEvent> | HostedFact;
export type TeamRefusal = DirectoryRefusal | "role_required";
type Decision = { ok: true; facts: DirectoryFact[] } | { ok: false; error: TeamRefusal };
const refused = (error: TeamRefusal): Decision => ({ ok: false, error });
function emit(fact: DirectoryFact): Decision {
  return { ok: true, facts: [fact] };
}

export function decideDirectory(snapshot: DirectorySnapshot | null, cmd: TeamCommand): Decision {
  if (cmd.kind === "initialize") {
    if (snapshot) return refused("duplicate");
    const identity = "github" in cmd ? cmd.github : cmd.identity;
    if (!stableSubject(identity)) return refused("unstable_identity");
    const user: User = {
      id: cmd.id,
      roles: ["admin"],
      status: "active",
      identities: "github" in cmd ? [cmd.github] : [],
      ...(cmd.displayName !== undefined && { displayName: cmd.displayName }),
    };
    const initialized: DirectoryFact = {
      type: "directory.initialized",
      typeVersion: 1,
      payload: { owner: cmd.id, user },
    };
    return {
      ok: true,
      facts:
        "identity" in cmd
          ? [
              initialized,
              {
                type: "directory.identity_bound",
                typeVersion: 1,
                payload: { id: cmd.id, identity: cmd.identity, provedBy: "admin" },
              },
            ]
          : [initialized],
    };
  }
  if (!snapshot) return refused("unknown_user");
  // Hosted identities require the hosted binding or SSO ceremony even when supplied
  // through an older client that only knows the generic directory commands.
  const legacy = (i: Identity) => ["github", "tailnet", "linear", "slack"].includes(i.kind);
  if (
    ((cmd.kind === "bind_identity" || cmd.kind === "unbind_identity") && !legacy(cmd.identity)) ||
    (cmd.kind === "add_user" && cmd.user.identities?.some((i) => !legacy(i)))
  )
    return refused("role_required");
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
  if (cmd.kind === "set_forge_group") {
    if (!snapshot.groups.some((g) => g.id === cmd.mapping.groupId))
      return refused("unknown_member");
    return emit({ type: "directory.forge_group_set", typeVersion: 1, payload: cmd.mapping });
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
  if (!user || snapshot.merged?.some((m) => m.from === id)) return refused("unknown_user");
  if (cmd.kind === "bind_hosted_identity" || cmd.kind === "unbind_hosted_identity") {
    if (!stableSubject(cmd.identity)) return refused("unstable_identity");
    const bound = snapshot.bindings.find((b) => !b.until && sameIdentity(b.identity, cmd.identity));
    if (cmd.kind === "unbind_hosted_identity")
      return bound?.id === id
        ? emit({
            type: "directory.identity_unbound",
            typeVersion: 1,
            payload: { id, identity: cmd.identity },
          })
        : refused("unknown_user");
    if (bound) return refused("duplicate");
    // SSO bindings require the dual-proof ceremony. Bootstrap uses the owner socket.
    if (cmd.identity.kind === "saml" || cmd.identity.kind === "oidc")
      return refused("role_required");
    return emit({
      type: "directory.identity_bound",
      typeVersion: 1,
      payload: { id, identity: cmd.identity, provedBy: "admin" },
    });
  }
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

// At a fixed journal revision only the proof window of an existing assignment may advance.
function refreshMaterialization(old: TeamOrgState, incoming: TeamOrgState) {
  let changed = false;
  const grants = old.grants.map((g) => {
    if (g.source === "admin") return g;
    const refresh = incoming.grants.find(
      (n) =>
        n.source === "sso" &&
        n.userId === g.userId &&
        n.connectionId === g.connectionId &&
        n.subject === g.subject &&
        n.scope.kind === g.scope.kind &&
        n.scope.id === g.scope.id &&
        n.role === g.role,
    );
    if (refresh?.source !== "sso" || refresh.checkedAt <= g.checkedAt) return g;
    changed = true;
    return { ...g, checkedAt: refresh.checkedAt, expiresAt: refresh.expiresAt };
  });
  return changed ? { ...old, grants } : old;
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
    case "directory.scim_synced":
    case "directory.user_tombstoned":
    case "directory.revocation_bumped":
      throw new Error("SCIM directory replay requires a SCIM-capable coordinator");
    case "directory.sso_provisioned": {
      const { id, identity, grant } = event.payload;
      const prior = jitGrant(state, id);
      if (prior && (!grant || prior.checkedAt > grant.checkedAt)) return state;
      const jitGrants = { ...state.jitGrants, [id]: grant ?? { checkedAt: 0, expiresAt: 0 } };
      if (state.users.some((u) => u.id === id)) return prior ? { ...state, jitGrants } : state;
      return {
        ...state,
        jitGrants,
        users: [...state.users, { id, status: "active", roles: ["viewer"], identities: [] }],
        bindings: [...state.bindings, { id, identity, from: at }],
      };
    }
    case "directory.forge_group_set":
      return {
        ...state,
        forgeGroups: [
          ...(state.forgeGroups ?? []).filter(
            (g) =>
              !sameForge(g.forge, event.payload.forge) ||
              g.handle.toLowerCase() !== event.payload.handle.toLowerCase(),
          ),
          event.payload,
        ],
      };
    case "directory.identity_bound":
      return {
        ...state,
        bindings: [
          ...state.bindings,
          { id: event.payload.id, identity: event.payload.identity, from: at },
        ],
      };
    case "directory.identity_unbound":
      return {
        ...state,
        bindings: state.bindings.map((b) =>
          !b.until && b.id === event.payload.id && sameIdentity(b.identity, event.payload.identity)
            ? { ...b, until: at }
            : b,
        ),
      };
    case "directory.org_materialized": {
      const p = event.payload,
        old = state.org;
      if (
        old &&
        (old.tenantId !== p.tenantId ||
          old.teamId !== p.teamId ||
          old.orgId !== p.orgId ||
          (old.revision === p.revision && old.journalRef !== p.journalRef))
      )
        throw Error("Conflicting org journal");
      if (old?.revision === p.revision) {
        const refreshed = refreshMaterialization(old, p);
        return refreshed === old ? state : { ...state, org: refreshed };
      }
      return old && old.revision > p.revision ? state : { ...state, org: p };
    }
    case "directory.users_merged": {
      const { from, into } = event.payload;
      const source = state.users.find((u) => u.id === from);
      if (
        !source ||
        from === into ||
        from === state.owner ||
        !state.users.some((u) => u.id === into && u.status === "active")
      )
        throw Error("Invalid merge");
      const moved = state.bindings.filter((b) => b.id === from && !b.until);
      return {
        ...state,
        merged: [...(state.merged ?? []), { from, into }],
        sessionEpochs: {
          ...state.sessionEpochs,
          [from]: (state.sessionEpochs?.[from] ?? 0) + 1,
          [into]: (state.sessionEpochs?.[into] ?? 0) + 1,
        },
        users: state.users.map((u) =>
          u.id === from
            ? { ...u, status: "deactivated", roles: [], identities: [] }
            : u.id === into
              ? { ...u, identities: [...u.identities, ...source.identities] }
              : u,
        ),
        bindings: [
          ...state.bindings.map((b) => (b.id === from && !b.until ? { ...b, until: at } : b)),
          ...moved.map((b) => ({ ...b, id: into, from: at })),
        ],
      };
    }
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
    case "user.roles_set": {
      const jit = jitGrant(state, event.payload.id);
      return {
        ...state,
        ...(jit && { jitGrants: { ...state.jitGrants, [event.payload.id]: null } }),
        users: patch(event.payload.id, (u) => ({ ...u, roles: event.payload.roles })),
      };
    }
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
      return {
        ...state,
        groups: state.groups.filter((g) => g.id !== event.payload.id),
        ...(state.forgeGroups && {
          forgeGroups: state.forgeGroups.filter((g) => g.groupId !== event.payload.id),
        }),
      };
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
      authenticatedBy: HostedAuthentication;
    })
  | DeviceCommand;

export type HostedCommand =
  | { kind: "sso_login"; result: LoginResult }
  | { kind: "sso_link"; result: LoginResult; session: LoginSession }
  | {
      kind: "sso_merge";
      result: LoginResult;
      session: LoginSession;
      adminProof: HostedAuthentication;
    }
  | { kind: "org_materialize"; fact: OrgFact };
type HostedOptions = {
  tenantId: string;
  teamId: string;
  admit: (connectionId: string, proof: SsoProof) => boolean;
};
export function hostedDirectoryDomain(
  options: HostedOptions,
): Domain<AuthenticatedDirectoryCommand | HostedCommand, { directory: DirectorySnapshot | null }> {
  const base = directoryDomain();
  return {
    ...base,
    decide(command, state, now) {
      const { actor, body } = command;
      if (body.kind === "org_materialize") {
        const { payload } = body.fact;
        if (
          command.stream !== "directory" ||
          actor.kind !== "system" ||
          actor.component !== "org-fanout" ||
          !state.directory ||
          !validHostedFact(body.fact) ||
          payload.tenantId !== options.tenantId ||
          payload.teamId !== options.teamId
        )
          throw new DirectoryCommandError("role_required");
        const previous = state.directory.org;
        if (
          previous &&
          (previous.orgId !== payload.orgId ||
            (previous.revision === payload.revision && previous.journalRef !== payload.journalRef))
        )
          throw Error("Conflicting org journal");
        if (
          previous &&
          (previous.revision > payload.revision ||
            (previous.revision === payload.revision &&
              refreshMaterialization(previous, payload) === previous))
        )
          return [];
        return [body.fact];
      }
      if (body.kind === "sso_login" || body.kind === "sso_link" || body.kind === "sso_merge") {
        const s = state.directory,
          ctx = body.result.context;
        if (
          !s ||
          command.stream !== "directory" ||
          ctx.tenantId !== options.tenantId ||
          ctx.teamId !== options.teamId ||
          !options.admit(ctx.connectionId, body.result.proof)
        )
          throw new DirectoryCommandError("role_required");
        if (body.kind === "sso_merge") {
          if (
            actor.kind !== "user" ||
            !directoryView(s).canActAs(body.adminProof, actor, "directory.manage")
          )
            throw new DirectoryCommandError("role_required");
          return [mergeSsoUsers(s, body.result, body.session, now, actor.id)];
        }
        if (actor.kind !== "system" || actor.component !== "sso")
          throw new DirectoryCommandError("role_required");
        if (body.kind === "sso_link") return [linkSsoIdentity(s, body.result, body.session, now)];
        return provisionSso(s, body.result, now, () => true).facts;
      }
      return base.decide({ ...command, body }, state, now);
    },
  };
}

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
    accepts: (e) =>
      directoryEvent(e) &&
      validate("Event", e).ok &&
      (!e.type.startsWith("directory.") ||
        e.type === "directory.initialized" ||
        e.type === "directory.default_role_set" ||
        validHostedFact(e)),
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
