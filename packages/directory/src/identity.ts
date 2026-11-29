import type { Identity as LegacyIdentity, Principal, Role } from "@agentrail/contracts";

export type SsoIdentity =
  | { kind: "oidc"; issuer: string; sub: string }
  | {
      kind: "saml";
      issuer: string;
      spEntityId: string;
      subject:
        | { kind: "nameId"; format: "persistent"; value: string }
        | { kind: "attribute"; name: string; value: string };
    };
export type HostedIdentity =
  | { kind: "gitlab"; origin: string; userId: string; login?: string }
  | { kind: "bitbucket"; accountUuid: string; login?: string }
  | (SsoIdentity & { connectionId: string });
export type DirectoryIdentity = LegacyIdentity | HostedIdentity;
export type ForgeScope = { kind: "github" | "bitbucket" } | { kind: "gitlab"; origin: string };
export type ForgeGroup = {
  forge: ForgeScope;
  handle: string;
  groupId: string;
  repositoryIds: string[];
};
export function sameForge(a: ForgeScope, b: ForgeScope) {
  return (
    a.kind === b.kind && (a.kind !== "gitlab" || (b.kind === "gitlab" && a.origin === b.origin))
  );
}
const uuidText = (uuid: string) => uuid.replace(/^\{(.*)\}$/, "$1").toLowerCase();
const parts = (...values: string[]) => values.map(encodeURIComponent).join("/");

export const person = (id: string): Principal => ({ kind: "user", id });

export function identityPrincipal(identity: DirectoryIdentity): Principal {
  switch (identity.kind) {
    case "oidc":
      return person(parts("oidc", identity.connectionId, identity.issuer, identity.sub));
    case "saml":
      return person(
        parts(
          "saml",
          identity.connectionId,
          identity.issuer,
          identity.spEntityId,
          identity.subject.kind,
          identity.subject.kind === "attribute" ? identity.subject.name : identity.subject.format,
          identity.subject.value,
        ),
      );
    case "gitlab":
      return person(parts("gitlab", identity.origin, identity.userId));
    case "bitbucket":
      return person(parts("bitbucket", uuidText(identity.accountUuid)));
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

export function sameIdentity(a: DirectoryIdentity, b: DirectoryIdentity): boolean {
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
export type HostedAuthentication = DirectoryAuthentication | HostedIdentity;
export type DirectoryAuthentication =
  | LegacyIdentity
  | { kind: "owner_socket" }
  | { kind: "owner_session" };

export function privileged(roles: readonly Role[]): boolean {
  return roles.some((role) => role === "admin" || role === "maintainer" || role === "approver");
}

export function stableSubject(identity: DirectoryIdentity): boolean {
  switch (identity.kind) {
    case "gitlab": {
      try {
        return (
          new URL(identity.origin).origin === identity.origin &&
          identity.origin.startsWith("https://") &&
          /^[1-9][0-9]*$/.test(identity.userId)
        );
      } catch {
        return false;
      }
    }
    case "bitbucket":
      return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
        uuidText(identity.accountUuid),
      );
    case "oidc":
      return !!(identity.connectionId && identity.issuer && identity.sub);
    case "saml":
      return !!(
        identity.connectionId &&
        identity.issuer &&
        identity.spEntityId &&
        identity.subject.value &&
        (identity.subject.kind === "attribute"
          ? identity.subject.name
          : identity.subject.format === "persistent")
      );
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
