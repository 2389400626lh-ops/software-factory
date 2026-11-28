/**
 * The run states Wave 8's engine added, in words (architecture-plan §2.4; packages/workflow,
 * "After the merge"): `stalled` (a worker died; the attempt runs again when a worker is free),
 * `verifying_live` (checks watched on the merge commit), `rolling_back` (a check failed after
 * the merge; a revert pull request waits for review) and a merge the merge queue holds (the run
 * stays `applying`). The server's reason and detail come first; these add what to expect.
 *
 * Also the actions a blocked run takes: the engine refuses `retry` on a gate failure (except
 * after the merge, where it watches the live checks again), so it isn't offered there.
 */
import { MIN_REASON } from "./decisions.ts";
import { RUN_STATE_LABEL } from "./states.ts";
import type { GateEvidence, RunDetail, RunSummary, SemanticState } from "./types.ts";

/**
 * A reason a server may give a run the merge queue holds. The engine keeps the run `applying`
 * with the reason it entered with (`effect_started`), so the run detail reads the queue from the
 * events (`mergeQueuedOf`); list views can tell only from this reason.
 */
export const MERGE_QUEUED_REASON = "merge_queued";

/**
 * The reason of a `queued` run whose next attempt waits for its connection check (P2-24,
 * `packages/workflow/src/preflight.ts`). The server's `detail` says when a check can't run yet.
 */
export const CHECKING_CONNECTIONS_REASON = "checking_connections";

/** How often the engine checks a run blocked `needs_connection` again, by default (P2-24). */
export const CONNECTION_RECHECK_S = 60;

export type PhaseKind =
  | "stalled"
  | "rolling_back"
  | "verifying_live"
  | "merge_queued"
  | "checking_connections";

export type RunPhase = {
  kind: PhaseKind;
  /** The state as the badge says it */
  label: string;
  s: SemanticState;
  /** What is happening and what comes next, in one sentence */
  headline: string;
  /** The server's own sentence, when it gave one */
  detail?: string;
  /** Where to look: the revert pull request, the queued pull request */
  link?: { label: string; url: string };
  /** When the wait ends: the live window, the merge queue's deadline */
  until?: number;
};

type PhaseInput = Pick<RunSummary, "state" | "statusReason" | "statusDetail"> &
  Partial<Pick<RunDetail, "mergeQueued" | "liveWatch" | "revert" | "stageRuns" | "artifact">>;

/** Is the merge waiting in the merge queue? From the events in a run detail, else the reason. */
export function isMergeQueued(run: PhaseInput): boolean {
  if (run.state !== "applying") return false;
  return run.mergeQueued !== undefined || run.statusReason === MERGE_QUEUED_REASON;
}

/** Is the run's next attempt waiting for its connection check? */
export const isCheckingConnections = (run: PhaseInput): boolean =>
  run.state === "queued" && run.statusReason === CHECKING_CONNECTIONS_REASON;

/**
 * The state's label: "merge queued" for an `applying` run the queue holds, "checking connections"
 * for a `queued` run whose attempt waits for its connection check.
 */
export function runStateLabel(run: PhaseInput): string {
  if (isMergeQueued(run)) return "merge queued";
  if (isCheckingConnections(run)) return "checking connections";
  return RUN_STATE_LABEL[run.state];
}

const list = (xs: readonly string[]) =>
  xs.length <= 1 ? (xs[0] ?? "") : `${xs.slice(0, -1).join(", ")} and ${xs.at(-1)}`;

/** The Wave 8 state a run is in, in words; undefined for every other state. */
export function phaseOf(run: PhaseInput): RunPhase | undefined {
  const detail = run.statusDetail ? { detail: run.statusDetail } : {};
  if (run.state === "stalled") {
    const lost = run.stageRuns?.findLast((r) => r.leaseExpiredAt !== undefined);
    const where = lost
      ? `The worker running ${lost.stageId}${lost.attempt > 1 ? ` (attempt ${lost.attempt})` : ""}${lost.worker ? ` on ${lost.worker}` : ""} stopped`
      : "A worker stopped";
    return {
      kind: "stalled",
      label: RUN_STATE_LABEL.stalled,
      s: "waiting",
      headline: `${where}. The factory runs the attempt again as soon as a worker is free; nothing is lost.`,
      ...detail,
    };
  }
  if (run.state === "rolling_back") {
    const url = run.revert?.url;
    return {
      kind: "rolling_back",
      label: RUN_STATE_LABEL.rolling_back,
      s: "waiting",
      headline:
        "A check failed after the merge. A revert pull request is open: review and merge it on the forge. The factory never merges its own revert.",
      ...detail,
      ...(url ? { link: { label: "The revert pull request", url } } : {}),
    };
  }
  if (run.state === "verifying_live") {
    const gates = run.liveWatch?.gates ?? [];
    return {
      kind: "verifying_live",
      label: RUN_STATE_LABEL.verifying_live,
      s: "running",
      headline: `Merged. Watching ${gates.length > 0 ? list(gates) : "the checks"} on the merge commit; a failure opens a revert pull request for review.`,
      ...detail,
      ...(run.liveWatch?.until !== undefined ? { until: run.liveWatch.until } : {}),
    };
  }
  if (isMergeQueued(run)) {
    const q = run.mergeQueued;
    const pr = q?.number ?? run.artifact?.pr?.number;
    const url = q?.url ?? run.artifact?.pr?.url;
    return {
      kind: "merge_queued",
      label: "merge queued",
      s: "running",
      headline: `Approved and in the merge queue: ${pr ? `PR #${pr}` : "the pull request"} lands when the queue merges it. It can't be canceled now.`,
      ...detail,
      ...(url ? { link: { label: pr ? `PR #${pr}` : "The pull request", url } } : {}),
    };
  }
  if (isCheckingConnections(run))
    return {
      kind: "checking_connections",
      label: "checking connections",
      s: "running",
      headline:
        "Checking that the connections this attempt needs are in place. It starts on its own once they are; a missing one blocks the run and says which.",
      ...detail,
    };
  return undefined;
}

/**
 * How to clear a `needs_connection` block (P2-24): connect the server on the factory's machine,
 * then the engine checks again: every minute, at once when a connection changes, or now on retry.
 * The web Connect flow comes in Wave 3 (P2-33).
 */
export function connectionHelp(
  run: Pick<RunSummary, "blocked">,
): { server?: string; command: string; text: string } | undefined {
  if (run.blocked?.reason !== "needs_connection") return undefined;
  const server = run.blocked.connection;
  return {
    ...(server ? { server } : {}),
    command: `factory connect ${server ?? "<server>"}`,
    text: `Connect ${server ?? "the server"} on the factory's machine. The factory checks again every ${CONNECTION_RECHECK_S} seconds, and as soon as a connection changes; "Check again" checks now.`,
  };
}

/** The semantic state of a run's badge, taking a queued merge into account. */
export function phaseState(run: PhaseInput, fallback: SemanticState): SemanticState {
  return phaseOf(run)?.s ?? fallback;
}

/* ------------------------------------------------------------------ blocked runs */

export type BlockedActionId = "retry" | "guide" | "waive" | "cancel";

export type BlockedAction = { id: BlockedActionId; label: string; hint: string };

type BlockedInput = Pick<RunSummary, "state" | "blocked" | "stages">;

/**
 * The retry a blocked run takes. For `outcome_unknown` (ADR-0018) it is always the effect's own
 * key, the one the person sees, so the factory looks that effect up first and the server refuses
 * the retry if the run has since moved to another block. Undefined when the block names no key:
 * a plain retry would be resolved against whatever the run is blocked on when it arrives, which
 * isn't what the person reviewed.
 */
export function retryActionOf(
  run: Pick<RunSummary, "blocked">,
): { kind: "retry"; effect?: string } | undefined {
  if (run.blocked?.reason !== "outcome_unknown") return { kind: "retry" };
  return run.blocked.effect ? { kind: "retry", effect: run.blocked.effect } : undefined;
}

/**
 * What a retry of an effect whose outcome is unknown does, in plain words (ADR-0018 rule 5), and
 * what it can't promise: a provider that records the first call only after the factory stopped
 * waiting for it is missed by the lookup, so the effect can happen twice.
 */
export function effectRetryText(key: string | undefined): { does: string; gap: string } {
  return {
    does: `Looks up whether ${key ?? "the effect"} already happened, under the same idempotency key, and asks for it again only if the lookup finds nothing.`,
    gap: "The lookup can miss a first request the provider records late, after the factory stopped waiting for its answer: then the effect happens twice. If a duplicate would matter, check the provider first.",
  };
}

/** Why an `outcome_unknown` retry can't be sent from here, or the key it is sent under. */
export type EffectKey =
  | { state: "loading" }
  | { state: "ready"; key: string }
  | { state: "unavailable"; why: string };

/**
 * The effect key a retry dialog may send, from the run as it was fetched when the dialog opened
 * (`failed`: the fetch failed). Never a retry without a key: a fetch that failed, a run that
 * moved off this block, or a block that names no key leave nothing to send.
 */
export function effectKeyOf(
  run: Pick<RunSummary, "state" | "blocked"> | null | undefined,
  failed = false,
): EffectKey {
  if (failed || run === undefined)
    return {
      state: "unavailable",
      why: "The run couldn't be loaded, so the effect's key isn't known and nothing is sent. Close this and try again.",
    };
  if (run === null)
    return {
      state: "unavailable",
      why: "This run isn't stored any more, so there is nothing to retry.",
    };
  if (run.state !== "blocked" || run.blocked?.reason !== "outcome_unknown")
    return {
      state: "unavailable",
      why: "The run has moved on: it is no longer blocked on an effect whose outcome is unknown. Open it to see where it is.",
    };
  if (!run.blocked.effect)
    return {
      state: "unavailable",
      why: "The run's history doesn't name the effect's key, so it can't be retried from here.",
    };
  return { state: "ready", key: run.blocked.effect };
}

/**
 * Does `retry` apply? The engine refuses it on a gate failure ("Gate failures need guidance, a
 * waiver or a rejection, not a retry"), except on a blocked `verify_live`, where it watches the
 * live checks again with a new window.
 */
export function retryApplies(run: BlockedInput): boolean {
  if (run.state !== "blocked" || !run.blocked) return false;
  // Only by the effect's key (ADR-0018): without one there is nothing to retry from here
  if (run.blocked.reason === "outcome_unknown") return run.blocked.effect !== undefined;
  // It starts on its own when its dependency merges: a retry would only block it again
  if (run.blocked.reason === "waiting_on_dependency") return false;
  if (run.blocked.reason !== "gate_failed") return true;
  return run.stages.some((s) => s.kind === "verify_live" && s.state === "failed");
}

/** A failed soft-mandatory gate on the current version: it can be waived, with a reason. */
export function waivableGates(evidence: readonly GateEvidence[]): GateEvidence[] {
  return evidence.filter(
    (g) => g.enforcement === "soft_mandatory" && (g.result === "fail" || g.result === "error"),
  );
}

/**
 * What a blocked run offers, for the actions this client can carry out. A gate failure gets
 * guidance, a waiver (when a failed gate can be waived) and cancel, never retry.
 */
export function blockedActions(
  run: BlockedInput,
  actions: ReadonlySet<string>,
  evidence: readonly GateEvidence[] = [],
): BlockedAction[] {
  if (run.state !== "blocked" || !run.blocked) return [];
  const out: BlockedAction[] = [];
  if (actions.has("retry") && retryApplies(run))
    out.push(
      run.blocked.reason === "needs_connection"
        ? {
            id: "retry",
            label: "Check again",
            hint: `Checks the connections now. The factory also checks every ${CONNECTION_RECHECK_S} seconds, and as soon as a connection changes.`,
          }
        : run.blocked.reason === "outcome_unknown"
          ? {
              id: "retry",
              label: "Check, then retry",
              hint: Object.values(effectRetryText(run.blocked.effect)).join(" "),
            }
          : {
              id: "retry",
              label: "Try again",
              hint:
                run.blocked.reason === "gate_failed"
                  ? "Watches the checks on the merge commit again, with a new window."
                  : run.blocked.reason === "budget_exceeded" && run.blocked.budget
                    ? "Admits it again by the same rule: it starts if its window has room now."
                    : "Picks up where the run stopped, once what blocked it is fixed.",
            },
    );
  if (
    actions.has("guide") &&
    run.blocked.reason !== "needs_connection" &&
    run.blocked.reason !== "waiting_on_dependency" &&
    // Refused at admission: no agent has started, so there is nobody to guide
    !(run.blocked.reason === "budget_exceeded" && run.blocked.budget)
  )
    out.push({
      id: "guide",
      label: "Guide the agent",
      hint: "Goes to the agent as one more attempt. It doesn't use up a gate retry.",
    });
  if (
    run.blocked.reason === "gate_failed" &&
    actions.has("waive") &&
    waivableGates(evidence).length > 0
  )
    out.push({
      id: "waive",
      label: "Waive a gate",
      hint: `A failed soft-mandatory gate can be waived on this version, with a reason of at least ${MIN_REASON} characters. Not by the requester or the agent.`,
    });
  if (actions.has("cancel"))
    out.push({
      id: "cancel",
      label: "Cancel the run",
      hint: "The run ends. Its branch and evidence stay.",
    });
  return out;
}

/** Why a blocked run offers no retry, when it doesn't: in the engine's terms. */
export function noRetryReason(run: BlockedInput): string | undefined {
  if (run.state !== "blocked" || !run.blocked) return undefined;
  if (run.blocked.reason === "outcome_unknown" && !run.blocked.effect)
    return "The run's history doesn't name the effect whose outcome is unknown, so it can't be retried from here: a retry without its key could land on another block.";
  if (retryApplies(run)) return undefined;
  if (run.blocked.reason === "waiting_on_dependency")
    return "Nothing to try again: it starts on its own when the change it depends on merges.";
  return "Trying again would fail the same way: a gate failure needs guidance for the agent, a waiver, or ending the run.";
}

/**
 * Runs a bulk retry may include: the others would only be refused. A run blocked as
 * `outcome_unknown` is retried on its own, by the key the person reviewed, never in bulk.
 */
export function retryable<T extends BlockedInput>(runs: readonly T[]): T[] {
  return runs.filter((r) => r.blocked?.reason !== "outcome_unknown" && retryApplies(r));
}
