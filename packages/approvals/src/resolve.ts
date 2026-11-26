import type { Approvers, Principal } from "@agentrail/contracts";
import type { ApprovalOpenInput, DirectoryView } from "@agentrail/workflow";
import type { CelPredicate } from "./cel.ts";
import { codeOwnerPrincipals, parseCodeOwners } from "./codeowners.ts";
import {
  parsePrincipalRef,
  principalKey,
  showPrincipal,
  teamMembers,
  uniquePrincipals,
} from "./principal.ts";

export type ResolveError = { code: string; message: string };

/** Who a set of approvers names, before separation of duties. Only users can decide. */
export type Resolution = {
  principals: Principal[];
  /** A short description of where they came from, for error messages. */
  source: string;
  notes: string[];
};

type Inputs = ApprovalOpenInput["resolverInputs"];

/** Expands a `PrincipalRef` to users: `user:x` is itself, `team:`/`group:` go through `teams`. */
export function expandRef(
  ref: string,
  teams: Inputs["teams"],
  roles?: Inputs["roles"],
  directory?: DirectoryView,
): Resolution | ResolveError {
  const parsed = parsePrincipalRef(ref);
  if (!parsed) return { code: "invalid_policy", message: `${ref} is not a principal reference` };
  if (parsed.kind === "role" && roles && !directory) {
    return { principals: users(teamMembers(roles, parsed.id) ?? []), source: ref, notes: [] };
  }
  if (directory?.mode === "team") {
    const members = directory.expand(ref);
    return {
      principals: members ?? [],
      source: ref,
      notes: members ? [] : [`${ref} has no known members`],
    };
  }
  if (parsed.kind === "user")
    return { principals: [{ kind: "user", id: parsed.id }], source: ref, notes: [] };
  if (parsed.kind === "role")
    return { principals: [], source: ref, notes: [`${ref}: roles can't be resolved yet`] };
  const members = teamMembers(teams, parsed.id);
  if (!members) return { principals: [], source: ref, notes: [`${ref} has no known members`] };
  return { principals: users(members), source: ref, notes: [] };
}

function users(list: readonly Principal[]): Principal[] {
  return uniquePrincipals(list.filter((p) => p.kind === "user"));
}

function isError(x: Resolution | ResolveError): x is ResolveError {
  return "code" in x;
}

/** Everyone the factory knows about here: the candidates a CEL `policy` is evaluated for. */
function candidates(input: ApprovalOpenInput): Principal[] {
  const { parties, resolverInputs } = input;
  const all: Principal[] = [resolverInputs.owner, parties.requester, parties.initiator];
  if (parties.lastPusher) all.push(parties.lastPusher);
  for (const members of Object.values(resolverInputs.teams ?? {})) all.push(...members);
  for (const members of Object.values(resolverInputs.roles ?? {})) all.push(...members);
  return users(all);
}

function teamsOf(p: Principal, teams: Inputs["teams"]): string[] {
  const key = principalKey(p);
  return Object.entries(teams ?? {})
    .filter(([, members]) => members.some((m) => principalKey(m) === key))
    .map(([name]) => name);
}

/** The JSON bindings CEL expressions see in an approval policy. */
export function celBindings(input: ApprovalOpenInput): Record<string, unknown> {
  const bindings: Record<string, unknown> = { run: { id: input.runId } };
  const paths = input.resolverInputs.changedPaths;
  if (paths) bindings.change = { paths, files_changed: paths.length };
  return bindings;
}

/**
 * Resolves one `Approvers` block to users, without fallback and without exclusions.
 * A resolver that finds nobody returns an empty list; the caller applies `fallback`.
 */
export function resolveApprovers(
  approvers: Approvers,
  input: ApprovalOpenInput,
  cel: CelPredicate,
  directory?: DirectoryView,
): Resolution | ResolveError {
  const { resolverInputs, parties } = input;
  if (approvers.static) {
    const principals: Principal[] = [];
    const notes: string[] = [];
    for (const ref of approvers.static) {
      const expanded = expandRef(ref, resolverInputs.teams, resolverInputs.roles, directory);
      if (isError(expanded)) return expanded;
      principals.push(...expanded.principals);
      notes.push(...expanded.notes);
    }
    return {
      principals: uniquePrincipals(principals),
      source: `static list ${approvers.static.join(", ")}`,
      notes,
    };
  }
  if (approvers.resolver) {
    const source = `${approvers.resolver} resolver`;
    switch (approvers.resolver) {
      case "codeowners": {
        if (resolverInputs.codeowners === undefined)
          return { principals: [], source, notes: ["no CODEOWNERS file was supplied"] };
        if (!resolverInputs.changedPaths?.length)
          return { principals: [], source, notes: ["no changed paths were supplied"] };
        const file = parseCodeOwners(resolverInputs.codeowners);
        const owned = codeOwnerPrincipals(
          file,
          resolverInputs.changedPaths,
          resolverInputs.teams,
          directory?.mode === "team" ? (slug) => directory.expand(`team:${slug}`) : undefined,
        );
        const notes = [
          ...file.issues.map((i) => `CODEOWNERS line ${i.line}: ${i.message}`),
          ...owned.notes,
        ];
        if (directory?.mode !== "team") return { principals: owned.principals, source, notes };
        const principals: Principal[] = [];
        for (const owner of owned.principals) {
          const principal = directory.expand(`user:${owner.id}`)?.[0];
          if (principal && directory.can(principal, "approvals.decide")) principals.push(principal);
          else notes.push(`${owner.id} is a code owner but has no approver role`);
        }
        return { principals: users(principals), source, notes };
      }
      case "requester":
        return { principals: users([parties.requester]), source, notes: [] };
      case "team": {
        const team = approvers.with?.team;
        if (typeof team !== "string" || !team)
          return {
            code: "invalid_policy",
            message: "the team resolver needs `with.team`, the team's name",
          };
        const members =
          directory?.mode === "team"
            ? directory.expand(`team:${team}`)
            : teamMembers(resolverInputs.teams, team);
        if (!members)
          return { principals: [], source, notes: [`team ${team} has no known members`] };
        return { principals: users(members), source: `team ${team}`, notes: [] };
      }
      default:
        return {
          code: "unsupported_resolver",
          message: `approver resolver ${approvers.resolver} is not supported (supported: codeowners, requester, team)`,
        };
    }
  }
  if (approvers.policy) {
    const principals: Principal[] = [];
    const notes: string[] = [];
    const base = celBindings(input);
    for (const candidate of candidates(input)) {
      const roles =
        directory?.mode === "team"
          ? directory.roles(candidate)
          : principalKey(candidate) === principalKey(resolverInputs.owner)
            ? ["owner"]
            : [];
      const result = cel(approvers.policy, {
        ...base,
        approver: { id: candidate.id, teams: teamsOf(candidate, resolverInputs.teams), roles },
      });
      if (result.ok) {
        if (result.value) principals.push(candidate);
      } else if (result.code === "compile_error")
        return {
          code: "invalid_policy",
          message: `approver policy ${approvers.policy} does not compile: ${result.message}`,
        };
      else
        notes.push(
          `approver policy could not be evaluated for ${showPrincipal(candidate)}: ${result.message}`,
        );
    }
    return { principals, source: `policy ${approvers.policy}`, notes };
  }
  return {
    code: "invalid_policy",
    message: "approvers need one of `static`, `resolver` or `policy`",
  };
}

export { isError as isResolveError };
