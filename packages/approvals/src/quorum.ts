import type { Principal } from "@agentrail/contracts";
import { assignSeats, type DirectoryView, type QuorumGroupState } from "@agentrail/workflow";

export { type Assignment, assignSeats, type QuorumGroupState } from "@agentrail/workflow";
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
