/**
 * Insights by group (Phase 2, P2-44): the Insights v0 numbers (`summarize`) for each directory
 * group, over the entries whose `groups` name it. Pure, as `insights.ts` is.
 *
 * An entry counts once in each group it names (a repeated name counts once), and it counts as
 * `ungrouped` when it names none: solo mode has no groups, and entries written before Wave 4
 * don't carry the field. So the groups' `runs` add up to the group memberships, not to the runs: a
 * run owned by two groups is in both. Copies of one run's entry are merged first, as the findings
 * report does, so each run counts once.
 */

import type { GroupId, LedgerEntry } from "@agentrail/contracts";
import { type InsightsOptions, inWindow, type KindInsights, summarize } from "./insights.ts";
import { mergeEntries } from "./merge.ts";

export type GroupInsights = {
  readonly group: GroupId;
  /** The Insights v0 numbers of the group's runs; `taskKind` is the group's id. */
  readonly insights: KindInsights;
};

export type InsightsByGroup = {
  readonly window: { readonly from?: string; readonly to?: string };
  /** Sorted by group id. */
  readonly groups: GroupInsights[];
  /** Runs in the window that name no group. */
  readonly ungrouped: number;
};

const byText = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/** The groups an entry names, once each, sorted. */
export const groupsOfEntry = (entry: LedgerEntry): GroupId[] =>
  [...new Set(entry.groups ?? [])].sort(byText);

export function insightsByGroup(
  entries: readonly LedgerEntry[],
  options: Pick<InsightsOptions, "from" | "to"> = {},
): InsightsByGroup {
  const scoped = mergeEntries(entries).filter((entry) => inWindow(entry, options));
  const members = new Map<GroupId, LedgerEntry[]>();
  let ungrouped = 0;
  for (const entry of scoped) {
    const groups = groupsOfEntry(entry);
    if (groups.length === 0) ungrouped += 1;
    for (const group of groups) {
      const list = members.get(group);
      if (list) list.push(entry);
      else members.set(group, [entry]);
    }
  }
  const groups = [...members.keys()]
    .sort(byText)
    .map((group) => ({ group, insights: summarize(group, members.get(group) ?? []) }));
  return {
    window: {
      ...(options.from === undefined ? {} : { from: options.from }),
      ...(options.to === undefined ? {} : { to: options.to }),
    },
    groups,
    ungrouped,
  };
}
