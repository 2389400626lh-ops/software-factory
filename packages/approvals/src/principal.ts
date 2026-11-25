import type { Principal } from "@agentrail/contracts";

/**
 * Principals compare by kind and case-insensitive id. GitHub logins and team slugs are
 * case-insensitive, and separation of duties must not be defeated by `Alice` versus `alice`.
 */
export function principalKey(p: Principal): string {
  return `${p.kind}:${p.id.toLowerCase()}`;
}

export function samePrincipal(a: Principal, b: Principal): boolean {
  return principalKey(a) === principalKey(b);
}

/**
 * The forge account a principal names. A person and a bot with the same login are one account:
 * when the factory acts with a person's own GitHub token, it is shown as `bot:<login>`, while that
 * account's reviews arrive as `user:<login>`. Separation of duties compares accounts, so the
 * factory's own identity can't come back as a reviewer under its other kind. Teams, groups and
 * roles keep their kind.
 */
export function accountKey(p: Principal): string {
  return p.kind === "user" || p.kind === "bot" ? `account:${p.id.toLowerCase()}` : principalKey(p);
}

export function sameAccount(a: Principal, b: Principal): boolean {
  return accountKey(a) === accountKey(b);
}

/** Whether `p` is one of `list`'s accounts (see `accountKey`). */
export function includesAccount(list: readonly Principal[], p: Principal): boolean {
  const key = accountKey(p);
  return list.some((x) => accountKey(x) === key);
}

export function includesPrincipal(list: readonly Principal[], p: Principal): boolean {
  const key = principalKey(p);
  return list.some((x) => principalKey(x) === key);
}

/** Drops duplicates, keeping the first occurrence and the input order. */
export function uniquePrincipals(list: readonly Principal[]): Principal[] {
  const seen = new Set<string>();
  const out: Principal[] = [];
  for (const p of list) {
    const key = principalKey(p);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(p);
  }
  return out;
}

export function showPrincipal(p: Principal): string {
  return `${p.kind}:${p.id}`;
}

export type ParsedRef = { kind: "user" | "team" | "group" | "role"; id: string };

/** A `PrincipalRef` such as `user:alice` or `team:platform`. */
export function parsePrincipalRef(ref: string): ParsedRef | null {
  const match = /^(user|team|group|role):([A-Za-z0-9][A-Za-z0-9_.@/-]*)$/.exec(ref);
  if (!match) return null;
  return { kind: match[1] as ParsedRef["kind"], id: match[2] as string };
}

/** Looks a team up by exact key first, then case-insensitively. */
export function teamMembers(
  teams: Record<string, Principal[]> | undefined,
  name: string,
): Principal[] | undefined {
  if (!teams) return undefined;
  if (Object.hasOwn(teams, name)) return teams[name];
  const lower = name.toLowerCase();
  for (const [key, members] of Object.entries(teams))
    if (key.toLowerCase() === lower) return members;
  return undefined;
}
