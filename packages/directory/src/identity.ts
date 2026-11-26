import type { Identity, Principal, Role } from "@agentrail/contracts";

export const person = (id: string): Principal => ({ kind: "user", id });

export function identityPrincipal(identity: Identity): Principal {
  switch (identity.kind) {
    case "github":
      // Only schema-valid logins occupy the legacy GitHub namespace.
      return person(
        /^[a-z0-9]+(?:-[a-z0-9]+)*$/i.test(identity.login)
          ? identity.login
          : `github/${identity.login}`,
      );
    case "tailnet":
      return person(`tailnet/${identity.login}`);
    case "slack":
      return person(`slack/${identity.team}/${identity.user}`);
    case "linear":
      return person(`linear/${identity.organization}/${identity.user}`);
  }
}

export function sameIdentity(a: Identity, b: Identity): boolean {
  if (a.kind === "github" && b.kind === "github") {
    if (a.id !== undefined && b.id !== undefined) return a.id === b.id;
    return a.login.toLowerCase() === b.login.toLowerCase();
  }
  if (a.kind === "tailnet" && b.kind === "tailnet" && a.id !== undefined && b.id !== undefined)
    return a.id === b.id;
  return a.kind === b.kind && identityPrincipal(a).id === identityPrincipal(b).id;
}

export function account(p: Principal): string {
  const kind = p.kind === "bot" ? "user" : p.kind;
  return `${kind}:${p.id.includes("/") ? p.id : p.id.toLowerCase()}`;
}

// Owner socket/session proof is supplied by the trusted server, never by the HTTP body.
export type DirectoryAuthentication =
  | Identity
  | { kind: "owner_socket" }
  | { kind: "owner_session" };

export function privileged(roles: readonly Role[]): boolean {
  return roles.some((role) => role === "admin" || role === "maintainer" || role === "approver");
}

export function stableSubject(identity: Identity): boolean {
  switch (identity.kind) {
    case "github":
      return Number.isSafeInteger(identity.id) && (identity.id ?? 0) > 0;
    case "slack":
      return /^[TE][A-Z0-9]{2,}$/.test(identity.team) && /^[UW][A-Z0-9]{2,}$/.test(identity.user);
    case "linear":
      return Boolean(identity.organization && identity.user);
    case "tailnet":
      // WhoIs's `UserProfile.ID`, as decimal text (`TailnetIdentity.id`); a login can be reassigned.
      return typeof identity.id === "string" && /^[1-9][0-9]*$/.test(identity.id);
  }
}
