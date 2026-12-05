import { noteDigest, noteIdOf } from "../fanout.ts";
import { LEASE_LAPSED, type RunCommand } from "./commands.ts";
import { type DecisionContext, emit, refuse } from "./context.ts";
import { branchIn } from "./fanout-state.ts";

/**
 * A note on the run's blackboard, from a branch's live lease. The writer names the revision it
 * read; a note written over a newer one is refused, so no sibling's note is lost unseen.
 */
export function appendNote(
  m: DecisionContext,
  cmd: Extract<RunCommand, { type: "blackboard_append" }>,
) {
  const at = branchIn(m, cmd.stage);
  // A branch that isn't running any more (its run ended, its fanout moved on) holds no lease.
  if (at === undefined)
    return refuse(
      LEASE_LAPSED,
      `The branch no longer holds the lease ${cmd.leaseId}, so its note isn't recorded.`,
    );
  if (at.def.share !== "blackboard")
    refuse("not_applicable", "Only a branch of a fanout that shares a blackboard writes to it.");
  const { b } = at;
  // Core admitted the note under the branch's lease row in this transaction (P2-R3d H3); the
  // branch must still hold that lease here, or nothing is recorded and no receipt is written.
  if (b.phase !== "leased" || b.lease?.leaseId !== cmd.leaseId)
    refuse(
      LEASE_LAPSED,
      `The branch no longer holds the lease ${cmd.leaseId}, so its note isn't recorded.`,
    );
  const text = typeof cmd.text === "string" ? cmd.text.trim() : "";
  if (text === "") refuse("reason_required", "A note needs text.");
  if (text.length > 2000) refuse("invalid_decision", "A note is at most 2000 characters.");
  const board = m.s.blackboard;
  if ((cmd.previousDigest ?? undefined) !== board?.digest)
    refuse("stale_binding", "The blackboard changed since you read it: read it again.");
  const noteId = noteIdOf((board?.notes.length ?? 0) + 1);
  emit(m, "blackboard.note_appended", {
    runId: m.s.runId,
    stage: cmd.stage,
    noteId,
    branch: b.branch,
    text,
    ...(board?.digest === undefined ? {} : { previousDigest: board.digest }),
    digest: noteDigest(board?.digest, noteId, m.s.loop ? b.gitBranch : b.branch, text),
  });
}
