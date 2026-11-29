import type { Role } from "@agentrail/contracts";
import type { DirectorySnapshot } from "./domain.ts";
import { type ForgeScope, identityPrincipal, privileged, stableSubject } from "./identity.ts";
import { freshGrant, type SsoGrantWindow, type SsoProof } from "./sso.ts";

export type ScopeRef = { kind: "org" | "team" | "project"; id: string };
export type OrgGrant = {
  scope: ScopeRef;
  userId: string;
  role: Role | "org_admin" | "team_admin";
} & (
  | { source: "admin" }
  | ({ source: "sso"; subject: string; connectionId: string } & SsoGrantWindow)
);
export type OrgHierarchy = {
  tenantId: string;
  orgId: string;
  teams: { id: string; projects: string[] }[];
  grants: OrgGrant[];
};
export type TeamOrgState = {
  tenantId: string;
  orgId: string;
  teamId: string;
  projects: string[];
  grants: OrgGrant[];
  revision: number;
  journalRef: string;
};
export type OrgFact = { type: "directory.org_materialized"; typeVersion: 1; payload: TeamOrgState };
export type AuthorizationScope = {
  tenantId: string;
  teamId: string;
  projectId?: string;
  revision: number;
  forge?: ForgeScope;
  now?: () => number;
};

export function validateHierarchy(org: OrgHierarchy) {
  const teams = new Set(org.teams.map((t) => t.id)),
    projects = org.teams.flatMap((t) => t.projects);
  if (
    !org.tenantId ||
    !org.orgId ||
    teams.size !== org.teams.length ||
    new Set(projects).size !== projects.length ||
    [...teams, ...projects].some((id) => !id)
  )
    throw Error("Invalid org hierarchy");
  for (const g of org.grants) {
    const valid =
      g.scope.kind === "org"
        ? g.scope.id === org.orgId
        : g.scope.kind === "team"
          ? teams.has(g.scope.id)
          : projects.includes(g.scope.id);
    if (
      !valid ||
      (g.role === "org_admin" && g.scope.kind !== "org") ||
      (g.role === "team_admin" && g.scope.kind !== "team")
    )
      throw Error("Invalid org grant scope");
  }
}
export function groupGrants(
  userId: string,
  connectionId: string,
  proof: SsoProof,
  rules: readonly { group: string; scope: ScopeRef; role: Role }[],
): OrgGrant[] {
  return rules
    .filter((r) => proof.groups.includes(r.group))
    .map(({ scope, role }) => ({
      scope,
      role,
      userId,
      source: "sso",
      subject: identityPrincipal({ ...proof.identity, connectionId }).id,
      connectionId,
      checkedAt: proof.checkedAt,
      expiresAt: proof.expiresAt,
    }));
}
/** Replace this connection's authoritative result, including an empty group list after revocation. */
export function syncGroupGrants(
  org: OrgHierarchy,
  userId: string,
  connectionId: string,
  proof: SsoProof,
  rules: Parameters<typeof groupGrants>[3],
): OrgHierarchy {
  const next = {
    ...org,
    grants: [
      ...org.grants.filter(
        (g) => g.userId !== userId || g.source !== "sso" || g.connectionId !== connectionId,
      ),
      ...groupGrants(userId, connectionId, proof, rules),
    ],
  };
  validateHierarchy(next);
  return next;
}
export function projectTeam(org: OrgHierarchy, teamId: string) {
  const team = org.teams.find((t) => t.id === teamId);
  const projects = team?.projects ?? [];
  return {
    tenantId: org.tenantId,
    orgId: org.orgId,
    teamId,
    projects,
    grants: team
      ? org.grants.filter(
          (g) =>
            g.scope.kind === "org" ||
            (g.scope.kind === "team" ? g.scope.id === teamId : projects.includes(g.scope.id)),
        )
      : [],
  };
}
export function scopedRoles(
  snapshot: DirectorySnapshot,
  userId: string,
  target: AuthorizationScope,
  requireForge = true,
): Role[] {
  const org = snapshot.org;
  if (
    !org ||
    org.revision !== target.revision ||
    org.teamId !== target.teamId ||
    org.tenantId !== target.tenantId ||
    (target.projectId !== undefined && !org.projects.includes(target.projectId))
  )
    return [];
  const time = (target.now ?? Date.now)();
  const matching = org.grants.filter(
    (g) => g.userId === userId && (g.scope.kind !== "project" || g.scope.id === target.projectId),
  );
  // More specific assignments override inherited ones from the same authority.
  const rank = { org: 0, team: 1, project: 2 };
  const source = (g: OrgGrant) => (g.source === "sso" ? `sso/${g.connectionId}` : "admin");
  const levels = new Map<string, number>();
  for (const g of matching)
    levels.set(source(g), Math.max(levels.get(source(g)) ?? 0, rank[g.scope.kind]));
  return matching.flatMap((g) => {
    if (rank[g.scope.kind] !== levels.get(source(g))) return [];
    const role = g.role === "org_admin" || g.role === "team_admin" ? "admin" : g.role;
    if (g.source === "sso") {
      if (
        !freshGrant(g, time) ||
        !snapshot.bindings.some(
          (b) =>
            b.id === userId &&
            !b.until &&
            (b.identity.kind === "oidc" || b.identity.kind === "saml") &&
            b.identity.connectionId === g.connectionId &&
            identityPrincipal(b.identity).id === g.subject,
        )
      )
        return [];
      if (
        requireForge &&
        privileged([role]) &&
        !snapshot.bindings.some(
          (b) =>
            !b.until &&
            b.id === userId &&
            b.identity.kind === target.forge?.kind &&
            (b.identity.kind !== "gitlab" ||
              (target.forge?.kind === "gitlab" && target.forge.origin === b.identity.origin)) &&
            stableSubject(b.identity),
        )
      )
        return [];
    }
    return [role];
  });
}
