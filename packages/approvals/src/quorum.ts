import type { Principal } from "@agentrail/contracts";
import type { ApprovalOpened, DirectoryView } from "@agentrail/workflow";
import { includesPrincipal } from "./principal.ts";

export type QuorumGroupState = ApprovalOpened["quorum"][number];

export type Assignment = {
  /** Approvals counted, at most the sum of every group's `required`. */
  filled: number;
  total: number;
  /** The group each counted actor was assigned to, by actor index. */
  groupOf: (string | undefined)[];
  /** Approvals counted per group. */
  perGroup: Map<string, number>;
};

/**
 * Assigns approving actors to quorum seats. Each actor fills at most one seat, in a group they
 * are eligible for, so a quorum always needs distinct people (one person can't satisfy two
 * groups). This is a maximum bipartite matching (augmenting paths), so the order decisions
 * arrive in never strands a group that a different assignment could fill.
 */
export function assignSeats(
  groups: readonly QuorumGroupState[],
  actors: readonly Principal[],
  directory?: DirectoryView,
): Assignment {
  // Historical alias overlap is symmetric but not transitive. If a maximum matching
  // contains a conflict, every valid assignment must omit at least one endpoint.
  function search(skip: ReadonlySet<number>): Assignment {
    const best = maximumMatching(groups, actors, skip);
    if (directory?.mode !== "team") return best;
    const matched = actors.map((_, i) => i).filter((i) => best.groupOf[i] !== undefined);
    for (const [index, a] of matched.entries()) {
      const b = matched
        .slice(index + 1)
        .find((b) => directory.samePerson(actors[a] as Principal, actors[b] as Principal));
      if (b === undefined) continue;
      const withoutA = search(new Set([...skip, a]));
      if (withoutA.filled === best.filled) return withoutA;
      // The other branch keeps a, so drop all actors conflicting with a.
      const conflicts = actors
        .map((_, i) => i)
        .filter(
          (i) => i !== a && directory.samePerson(actors[a] as Principal, actors[i] as Principal),
        );
      const withA = search(new Set([...skip, ...conflicts]));
      return withoutA.filled >= withA.filled ? withoutA : withA;
    }
    return best;
  }
  return search(new Set());
}

function maximumMatching(
  groups: readonly QuorumGroupState[],
  actors: readonly Principal[],
  skip: ReadonlySet<number>,
): Assignment {
  const seats: QuorumGroupState[] = [];
  for (const g of groups) for (let i = 0; i < g.required; i++) seats.push(g);
  const holder: (number | undefined)[] = seats.map(() => undefined);
  const eligibleFor = (actor: Principal, seat: QuorumGroupState) =>
    includesPrincipal(seat.eligible, actor);

  function place(actor: number, visited: Set<number>): boolean {
    for (const [s, seat] of seats.entries()) {
      if (visited.has(s) || !eligibleFor(actors[actor] as Principal, seat)) continue;
      visited.add(s);
      const current = holder[s];
      if (current === undefined || place(current, visited)) {
        holder[s] = actor;
        return true;
      }
    }
    return false;
  }

  for (const index of actors.keys()) if (!skip.has(index)) place(index, new Set());
  const groupOf: (string | undefined)[] = actors.map(() => undefined);
  const perGroup = new Map<string, number>(groups.map((g) => [g.group, 0]));
  let filled = 0;
  for (const [s, a] of holder.entries()) {
    if (a === undefined) continue;
    const group = (seats[s] as QuorumGroupState).group;
    groupOf[a] = group;
    perGroup.set(group, (perGroup.get(group) ?? 0) + 1);
    filled++;
  }
  return { filled, total: seats.length, groupOf, perGroup };
}

/** The first group in list order that does not have its count yet (for `order: sequential`). */
export function currentSequentialGroup(
  groups: readonly QuorumGroupState[],
  actors: readonly Principal[],
  directory?: DirectoryView,
): QuorumGroupState | undefined {
  // Sequential approvals fill groups in order, so assigning prefix by prefix is exact.
  for (let i = 0; i < groups.length; i++) {
    const prefix = groups.slice(0, i + 1);
    const assignment = assignSeats(prefix, actors, directory);
    if (assignment.filled < assignment.total) return groups[i];
  }
  return undefined;
}
