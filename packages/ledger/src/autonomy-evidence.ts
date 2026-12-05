import type { AuthorityFence, Bindings, FactoryEvent } from "@agentrail/contracts";
import { type AutonomyPolicy, type AutonomyState, tuple } from "./autonomy-eligibility.ts";

function sameBindings(a: Bindings, b: Bindings) {
  return (
    a.length > 0 &&
    a.length === b.length &&
    a.every((binding) =>
      b.some((other) => binding.name === other.name && binding.hash === other.hash),
    ) &&
    new Set(a.map((binding) => binding.name)).size === a.length
  );
}

function sameFence(a: AuthorityFence, b: AuthorityFence) {
  return (
    a.scopeKey === b.scopeKey &&
    a.epoch === b.epoch &&
    a.transitionId === b.transitionId &&
    a.transitionSeq === b.transitionSeq &&
    a.teamSwitchGen === b.teamSwitchGen &&
    a.globalSwitchGen === b.globalSwitchGen &&
    a.policyDigest === b.policyDigest &&
    a.mode === b.mode
  );
}

function appliedEffect(state: AutonomyState, effect: AutonomyState["effects"][string]) {
  if (effect.applied) return;
  effect.applied = true;
  const { runId, idempotencyKey, hash, approvalId } = effect;
  const runKey = tuple(runId);
  const pair = state.pairs[runKey];
  if (pair?.approvalId === approvalId && pair.disposition === "approved")
    pair.landedAt ??= Date.parse(state.evaluatedAt);
  const auto = state.autoRequests[tuple(runId, approvalId)];
  if (auto && (auto.sampled || state.sampledRuns[runKey])) {
    const auditId = tuple(runId, idempotencyKey, hash);
    state.audits[auditId] = {
      auditId,
      scopeKey: state.fence.scopeKey,
      runId,
      effect: effect.effect,
      artifactHash: hash,
      enqueuedAt: state.evaluatedAt,
      idempotencyKey,
    };
  }
}

/** Apply one admitted catalog fact to a private copy. Returns true on a new revocation. */
export function applyAutonomyEvidence(
  state: AutonomyState,
  event: FactoryEvent,
  policy: AutonomyPolicy,
): boolean {
  if (
    typeof event.payload !== "object" ||
    event.payload === null ||
    !("runId" in event.payload) ||
    typeof event.payload.runId !== "string"
  )
    return false;
  const runId = event.payload.runId;
  const key = tuple(runId);
  const pair = state.pairs[key];
  const time = Date.parse(state.evaluatedAt);
  switch (event.type) {
    case "approval.requested": {
      const p = event.payload;
      const snapshot = p.authority;
      if (snapshot?.scopeKey !== state.fence.scopeKey) break;
      if (snapshot.mode !== "shadow" || !sameFence(snapshot, state.fence)) break;
      if (pair?.predicted && pair.disposition === "declined" && pair.approvalId !== p.approvalId)
        break;
      if (pair && (!pair.invalid || pair.approvalId === p.approvalId)) {
        pair.ambiguous = true;
        break;
      }
      if (!pair && state.linkedRuns[key]) break;
      state.linkedRuns[key] = true;
      state.pairs[key] = {
        approvalId: p.approvalId,
        bindsTo: p.bindsTo,
        predicted: snapshot.shadowPrediction.wouldAutoApprove,
        votes: [],
        excludedUsers: (p.excluded ?? [])
          .filter((actor) => actor.kind === "user")
          .map((actor) => actor.id),
        ambiguous:
          !p.bindsTo.length ||
          (snapshot.shadowPrediction.wouldAutoApprove &&
            snapshot.shadowPrediction.vetoes.length > 0),
      };
      break;
    }
    case "approval.decided": {
      const p = event.payload;
      if (!pair || pair.approvalId !== p.approvalId) break;
      if (
        !sameBindings(pair.bindsTo, p.bindsTo) ||
        event.actor.kind !== "user" ||
        pair.excludedUsers.includes(event.actor.id) ||
        pair.votes.includes(event.actor.id) ||
        pair.disposition
      ) {
        pair.ambiguous = true;
        break;
      }
      pair.votes.push(event.actor.id);
      // A revision cannot redeem a false positive on the originally predicted binding.
      if (p.decision === "reject" || (p.decision === "request_changes" && pair.predicted))
        pair.disposition = "declined";
      else if (p.decision !== "approve") pair.invalid = true;
      break;
    }
    case "approval.satisfied":
      if (pair && pair.approvalId === event.payload.approvalId) {
        if (
          sameBindings(pair.bindsTo, event.payload.bindsTo) &&
          pair.votes.length &&
          !pair.disposition
        )
          pair.disposition = "approved";
        else pair.ambiguous = true;
      }
      break;
    case "approval.expired":
    case "approval.invalidated":
    case "approval.independence_lost":
    case "approval.carried_over":
      if (
        pair?.approvalId === event.payload.approvalId &&
        !(pair.predicted && pair.disposition === "declined")
      )
        pair.invalid = true;
      break;
    case "gate.result_recorded": {
      const count = event.payload.findings?.filter((f) => f.severity === "high").length ?? 0;
      if (count) state.high[key] = (state.high[key] ?? 0) + count;
      break;
    }
    case "change.resolved": {
      const p = event.payload;
      if (p.resolution === "merged") {
        for (const effect of Object.values(state.effects)) {
          if (effect.queued && effect.runId === runId && effect.hash === p.artifactHash)
            appliedEffect(state, effect);
        }
      }
      if (
        !pair ||
        (pair.disposition === "declined" &&
          (p.resolution === "closed" ||
            (pair.predicted && !pair.bindsTo.some((b) => b.hash === p.artifactHash))))
      )
        break;
      if (
        p.resolution === "merged" &&
        pair.disposition === "approved" &&
        pair.bindsTo.some((b) => b.hash === p.artifactHash)
      )
        pair.landedAt ??= time;
      else pair.ambiguous = true;
      break;
    }
    case "change.reverted":
      if (state.linkedRuns[key] && state.reverted[key] === undefined) {
        state.reverted[key] = time;
        return true;
      }
      break;
    case "autonomy.audit_sampled":
      if (event.payload.scopeKey === state.fence.scopeKey && event.payload.sampledForAudit)
        state.sampledRuns[key] = true;
      break;
    case "approval.auto_approved": {
      const p = event.payload;
      if (p.authority?.scopeKey === state.fence.scopeKey) {
        state.linkedRuns[key] = true;
        state.autoRequests[tuple(runId, p.approvalId)] = {
          sampled: p.sampledForAudit || !!state.autoRequests[tuple(runId, p.approvalId)]?.sampled,
          bindsTo: p.bindsTo,
        };
      }
      break;
    }
    case "effect.requested": {
      const p = event.payload;
      if (
        p.kind !== "effector" ||
        p.effect !== policy.scope.action ||
        !p.approvalId ||
        !p.artifactHash
      )
        break;
      const auto = state.autoRequests[tuple(runId, p.approvalId)];
      if (
        !(auto?.bindsTo ?? (p.approvalId === pair?.approvalId ? pair.bindsTo : [])).some(
          (b) => b.hash === p.artifactHash,
        )
      )
        break;
      state.effects[tuple(runId, p.idempotencyKey)] ??= {
        runId,
        approvalId: p.approvalId,
        hash: p.artifactHash,
        effect: p.effect,
        idempotencyKey: p.idempotencyKey,
      };
      break;
    }
    case "effect.succeeded": {
      const p = event.payload;
      const effect = state.effects[tuple(runId, p.idempotencyKey)];
      if (!effect || effect.applied || p.effect !== effect.effect || p.kind !== "effector") break;
      if (p.result?.status === "queued") effect.queued = true;
      else appliedEffect(state, effect);
      break;
    }
    case "autonomy.audit_completed": {
      const p = event.payload;
      if (p.scopeKey !== state.fence.scopeKey || event.actor.kind !== "user") break;
      const key = tuple(runId, p.idempotencyKey, p.artifactHash);
      const audit = state.audits[key];
      if (audit && audit.effect === p.effect && audit.auditId === p.auditId)
        delete state.audits[key];
      return p.outcome === "fail";
    }
    case "autonomy.incident_recorded":
      return event.payload.scopeKey === state.fence.scopeKey;
  }
  return false;
}
