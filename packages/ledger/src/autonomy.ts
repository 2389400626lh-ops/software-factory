import {
  autonomyScopeKey,
  type EventEnvelope,
  type FactoryEvent,
  validateRef,
} from "@agentrail/contracts";
import {
  type AutonomyDigest,
  type AutonomyPolicy,
  type AutonomyState,
  backlogExceeded,
  evaluateAutonomy,
  tuple,
} from "./autonomy-eligibility.ts";
import { applyAutonomyEvidence } from "./autonomy-evidence.ts";

export {
  type AutonomyDigest,
  type AutonomyPolicy,
  type AutonomyState,
  decisionAuthoritySnapshot,
  evaluateAutonomy,
} from "./autonomy-eligibility.ts";

function demote(state: AutonomyState, event: EventEnvelope) {
  if (state.cohort) state.transitionCohort = state.cohort;
  state.fence = {
    ...state.fence,
    mode: "approve",
    epoch: state.fence.epoch + 1,
    transitionId: event.id,
    transitionSeq: state.fence.transitionSeq + 1,
  };
  state.pairs = {};
}

function applySwitch(
  state: AutonomyState,
  event: Extract<FactoryEvent, { type: "autonomy.switch_changed" }>,
  policy: AutonomyPolicy,
) {
  const { target, generation, enabled } = event.payload;
  if (target.kind === "global") {
    if (generation <= state.fence.globalSwitchGen) return;
    state.fence.globalSwitchGen = generation;
    state.globalSwitchActive = enabled;
  } else {
    if (
      target.teamId !== policy.scope.teamId ||
      target.tenantId !== policy.scope.tenantId ||
      target.workflow !== policy.workflow ||
      generation <= state.fence.teamSwitchGen
    )
      return;
    state.fence.teamSwitchGen = generation;
    state.teamSwitchActive = enabled;
  }
  demote(state, event);
}

/**
 * Register under a distinct projection name containing initial.fence.scopeKey.
 * The core writer updates this global row inside the journal append transaction and
 * rebuilds versioned rows from history. Pass the pinned, fully overlaid policy for
 * this key. The digest function is shared with the compiler and authority writer.
 */
export function createAutonomyProjection(input: AutonomyPolicy, digest: AutonomyDigest) {
  const policy = structuredClone(input);
  const scopeKey = autonomyScopeKey(policy.scope, policy.behavior, digest);
  const scope = { ...policy.scope, behavioralConfigDigest: digest(policy.behavior) };
  if (
    !validateRef("domain.schema.json#/$defs/BehavioralConfig", policy.behavior).ok ||
    !validateRef("domain.schema.json#/$defs/AutonomyScope", scope).ok
  )
    throw new RangeError("invalid autonomy scope");
  const initial: AutonomyState = {
    fence: {
      scopeKey,
      policyDigest: scope.policyDigest,
      epoch: 0,
      transitionSeq: 0,
      transitionId: scopeKey,
      teamSwitchGen: 0,
      globalSwitchGen: 0,
      mode: "approve",
    },
    cutoffSeq: 0,
    evaluatedAt: new Date(0).toISOString(),
    eligible: false,
    backlogPaused: false,
    teamSwitchActive: false,
    globalSwitchActive: false,
    audits: {},
    autoRequests: {},
    effects: {},
    pairs: {},
    linkedRuns: {},
    high: {},
    reverted: {},
    through: {},
    sampledRuns: {},
    ...(policy.settings && { settings: policy.settings }),
  };
  function reduce(previous: AutonomyState, envelope: EventEnvelope): AutonomyState {
    if (previous.fence.scopeKey !== scopeKey)
      throw new RangeError("autonomy projection key mismatch");
    // Core admits each writer's envelopes in contiguous sequence order.
    const writerKey = tuple(envelope.node);
    const through = previous.through[writerKey] ?? 0;
    if (envelope.seq <= through) return previous;
    if (envelope.seq !== through + 1) throw new RangeError("autonomy journal sequence gap");
    const event = envelope as FactoryEvent;
    if (!policy.authorityNodes.includes(envelope.node)) {
      // Imported histories can advance the journal cursor but cannot supply authority or time.
      const cutoffSeq = previous.cutoffSeq + 1;
      return {
        ...previous,
        cutoffSeq,
        through: { ...previous.through, [writerKey]: envelope.seq },
        ...(previous.cohort && { cohort: { ...previous.cohort, cutoffSeq } }),
      };
    }
    const state = structuredClone(previous);
    state.through[writerKey] = envelope.seq;
    const at = Math.max(Date.parse(previous.evaluatedAt), Date.parse(event.occurredAt));
    state.evaluatedAt = new Date(at).toISOString();
    // Check the pre-event queue too: a late completion cannot erase an overdue interval.
    const paused = backlogExceeded(state, policy.floor, at);
    if (paused && !previous.backlogPaused) demote(state, event);
    if (event.typeVersion === 1) {
      if (event.type === "autonomy.switch_changed") applySwitch(state, event, policy);
      else if (event.type === "autonomy.demoted") {
        const fence = event.payload.fence;
        if (
          fence.scopeKey === scopeKey &&
          fence.policyDigest === scope.policyDigest &&
          fence.epoch > state.fence.epoch &&
          fence.transitionSeq > state.fence.transitionSeq
        ) {
          demote(state, event);
          state.fence = {
            ...fence,
            teamSwitchGen: state.fence.teamSwitchGen,
            globalSwitchGen: state.fence.globalSwitchGen,
          };
        }
      } else if (event.type === "autonomy.promoted") {
        const { fence, cohort } = event.payload;
        const check = evaluateAutonomy(
          { ...state, evaluatedAt: cohort.evaluatedAt },
          policy,
          digest,
        );
        if (
          fence.scopeKey === scopeKey &&
          fence.policyDigest === scope.policyDigest &&
          fence.teamSwitchGen === state.fence.teamSwitchGen &&
          fence.globalSwitchGen === state.fence.globalSwitchGen &&
          fence.epoch === state.fence.epoch &&
          fence.transitionSeq > state.fence.transitionSeq &&
          !state.globalSwitchActive &&
          !state.teamSwitchActive &&
          !paused &&
          Date.parse(cohort.evaluatedAt) >= Date.parse(previous.evaluatedAt) &&
          Date.parse(cohort.evaluatedAt) <= at &&
          check.cohort &&
          digest(check.cohort) === digest(cohort) &&
          ((fence.mode === "shadow" && state.fence.mode === "approve") ||
            (fence.mode === "auto" && state.fence.mode === "shadow" && check.eligible))
        ) {
          state.fence = { ...fence };
          state.transitionCohort = check.cohort;
        }
      } else if (applyAutonomyEvidence(state, event, policy)) {
        Object.assign(
          state,
          evaluateAutonomy({ ...state, cutoffSeq: previous.cutoffSeq + 1 }, policy, digest),
        );
        if (state.fence.epoch === previous.fence.epoch) demote(state, event);
      }
    }
    const exceeded = backlogExceeded(state, policy.floor, at);
    if (exceeded && !paused && !previous.backlogPaused) demote(state, event);
    state.backlogPaused = exceeded;
    state.cutoffSeq++;
    Object.assign(state, evaluateAutonomy(state, policy, digest));
    if (state.fence.mode === "auto" && !state.eligible) {
      demote(state, event);
      Object.assign(state, evaluateAutonomy(state, policy, digest));
    }
    return state;
  }
  Object.assign(initial, evaluateAutonomy(initial, policy, digest));
  return { version: 1, initial, reduce } as const;
}
