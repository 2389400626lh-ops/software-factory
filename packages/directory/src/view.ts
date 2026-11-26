import type { AccessAction, Principal, Role } from "@agentrail/contracts";
import type { DirectoryView } from "@agentrail/workflow";
import type { DirectorySnapshot } from "./domain.ts";
import {
  account,
  type DirectoryAuthentication,
  identityPrincipal,
  person,
  privileged,
  sameIdentity,
  stableSubject,
} from "./identity.ts";

export const permissionTable = {
  read: "viewer",
  read_restricted: "maintainer",
  "work_items.create": "requester",
  "runs.act_own": "requester",
  "runs.act_any": "maintainer",
  "approvals.decide": "approver",
  "runs.revert": "approver",
  "gates.operate": "maintainer",
  "workflows.propose": "maintainer",
  "directory.manage": "admin",
  "team_policy.manage": "admin",
  "connections.manage": "admin",
  "nodes.manage": "admin",
} as const satisfies Record<AccessAction, Role>;

const implied: Record<Role, Role[]> = {
  admin: ["admin", "maintainer", "approver", "requester", "viewer"],
  maintainer: ["maintainer", "approver", "requester", "viewer"],
  approver: ["approver", "viewer"],
  requester: ["requester", "viewer"],
  viewer: ["viewer"],
};

export type TeamDirectoryView = DirectoryView & {
  authenticatedPrincipal(proof: DirectoryAuthentication): Principal;
  /** Call on the action transaction's projection with proof from the authenticated edge. */
  canActAs(
    proof: DirectoryAuthentication,
    actor: Principal,
    action: AccessAction,
    run?: { requester: Principal },
  ): boolean;
};

export function directoryView(snapshot: DirectorySnapshot): TeamDirectoryView {
  const user = (id: string) => snapshot.users.find((u) => u.id === id);
  function roles(p: Principal): Role[] {
    const u = p.kind === "user" && user(p.id);
    return u && u.status === "active" ? [...new Set(u.roles.flatMap((r) => implied[r]))] : [];
  }

  // Build one-hop edges. Following the graph transitively would merge unrelated people
  // whenever a login moved. A stable GitHub subject can have several recorded logins.
  const edges = new Map<string, Map<string, Principal>>();
  function edge(from: Principal, to: Principal) {
    const key = account(from);
    const neighbors = edges.get(key) ?? new Map<string, Principal>();
    neighbors.set(account(to), to);
    edges.set(key, neighbors);
  }
  const logins = new Map<number, Set<string>>();
  for (const { identity } of snapshot.bindings) {
    if (identity.kind !== "github" || identity.id === undefined) continue;
    const names = logins.get(identity.id) ?? new Set<string>();
    names.add(identity.login);
    logins.set(identity.id, names);
  }
  for (const { id, identity } of snapshot.bindings) {
    const names =
      identity.kind === "github" && identity.id !== undefined
        ? (logins.get(identity.id) ?? [])
        : [identityPrincipal(identity).id];
    for (const name of names) {
      edge(person(id), person(name));
      edge(person(name), person(id));
    }
  }
  const aliases = (p: Principal) => [p, ...(edges.get(account(p))?.values() ?? [])];
  function samePerson(a: Principal, b: Principal) {
    const keys = new Set(aliases(a).map(account));
    return aliases(b).some((p) => keys.has(account(p)));
  }
  const view: TeamDirectoryView = {
    mode: "team",
    user,
    roles,
    aliases,
    samePerson,
    resolve(identity) {
      if (identity.kind === "github" && stableSubject(identity)) {
        const stable = snapshot.users.find((u) =>
          u.identities.some((i) => i.kind === "github" && i.id === identity.id),
        );
        if (stable) return person(stable.id);
      }
      // A recycled login without a numeric id can match two different accounts.
      const matches = snapshot.users.filter((u) =>
        u.identities.some((i) => sameIdentity(identity, i)),
      );
      const match = matches.length === 1 && matches[0];
      // Historical login-only bindings remain useful for exclusions. A privileged
      // account needs the stable provider subject on both sides of authentication.
      if (
        !match ||
        (privileged(match.roles) &&
          !match.identities.some(
            (bound) =>
              stableSubject(identity) && stableSubject(bound) && sameIdentity(bound, identity),
          ))
      )
        return identityPrincipal(identity);
      return person(match.id);
    },
    expand(ref) {
      const [kind, id] = ref.split(":");
      if (!id) return undefined;
      const active = snapshot.users.filter((u) => u.status === "active");
      if (kind === "user") {
        if (active.some((u) => u.id === id)) return [person(id)];
        // A CODEOWNERS or policy login selects candidates. The actor still has to
        // authenticate by stable subject before exercising the selected permission.
        const matches = snapshot.users.filter((u) =>
          u.identities.some(
            (i) =>
              i.kind === "github" &&
              i.login.toLowerCase() === id.toLowerCase() &&
              (!privileged(u.roles) || stableSubject(i)),
          ),
        );
        const match = matches.length === 1 && matches[0];
        return match && match.status === "active" ? [person(match.id)] : undefined;
      }
      if (kind === "role" && Object.hasOwn(implied, id))
        return active
          .filter((u) => roles(person(u.id)).includes(id as Role))
          .map((u) => person(u.id));
      if (kind === "group" || kind === "team") {
        const group = snapshot.groups.find((g) => g.id === id.toLowerCase());
        return group?.members.filter((m) => user(m)?.status === "active").map(person);
      }
      return undefined;
    },
    can(p, action, run) {
      if (
        action === "read" &&
        snapshot.defaultRole === "viewer" &&
        p.kind === "user" &&
        !user(p.id)
      )
        return true;
      if (!roles(p).includes(permissionTable[action])) return false;
      return (
        action !== "runs.act_own" || (run?.requester.kind === "user" && run.requester.id === p.id)
      );
    },
    authenticatedPrincipal(proof) {
      return proof.kind === "owner_socket" || proof.kind === "owner_session"
        ? person(snapshot.owner)
        : view.resolve(proof);
    },
    canActAs(proof, actor, action, run) {
      const now = view.authenticatedPrincipal(proof);
      return now.kind === actor.kind && now.id === actor.id && view.can(actor, action, run);
    },
    owners(repo) {
      return snapshot.groups.filter((g) =>
        g.repos?.some((glob) =>
          new RegExp(`^${glob.replaceAll(".", "\\.").replaceAll("*", "[^/]*")}$`, "i").test(repo),
        ),
      );
    },
  };
  return view;
}

export function soloDirectory(owner: Principal): DirectoryView {
  const key = (p: Principal) => `${p.kind === "bot" ? "user" : p.kind}:${p.id.toLowerCase()}`;
  return {
    mode: "solo",
    resolve: identityPrincipal,
    aliases: (p) => [p],
    samePerson: (a, b) => key(a) === key(b),
    user: () => undefined,
    roles: () => [],
    expand: (ref) => (ref.startsWith("user:") ? [person(ref.slice(5))] : undefined),
    can: (p, action) =>
      action === "approvals.decide" || (p.kind === owner.kind && key(p) === key(owner)),
    owners: () => [],
  };
}
