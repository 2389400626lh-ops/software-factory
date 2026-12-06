import type { Principal } from "@agentrail/contracts";
import {
  digestOf,
  type Effector,
  type EffectRequest,
  type EffectResult,
} from "@agentrail/workflow";

/** The first allowlisted runbook changes only a deployment replica count. */
export interface RunbookPlan {
  tenant: string;
  team: string;
  incident: string;
  run_id: string;
  runbook: "scale_deployment";
  revision: string;
  target: string;
  replicas: number;
}

export interface RunbookPolicy {
  tenant: string;
  team: string;
  incident: string;
  runId: string;
  revision: string;
  target: string;
  maxReplicas: number;
}

export interface DeploymentObservation {
  state_hash: string;
  current_replicas: number;
}

const digest = (s: string) => /^sha256:[0-9a-f]{64}$/.test(s);
const count = (n: number) => Number.isSafeInteger(n) && n >= 0;

/** The hash covers the exact plan and trusted read-only observation shown to the approver. */
export function previewRunbook(
  plan: RunbookPlan,
  policy: RunbookPolicy,
  observed: DeploymentObservation,
) {
  if (
    !policy.tenant ||
    !policy.team ||
    !policy.incident ||
    !policy.runId ||
    !policy.target ||
    plan.tenant !== policy.tenant ||
    plan.team !== policy.team ||
    plan.incident !== policy.incident ||
    plan.run_id !== policy.runId ||
    plan.runbook !== "scale_deployment" ||
    !digest(policy.revision) ||
    plan.revision !== policy.revision ||
    plan.target !== policy.target ||
    !count(policy.maxReplicas) ||
    !count(plan.replicas) ||
    plan.replicas < 1 ||
    plan.replicas > policy.maxReplicas ||
    !digest(observed.state_hash) ||
    !count(observed.current_replicas)
  )
    return undefined;
  // Select only the allowlisted arguments, including when called from untyped adapters.
  const { tenant, team, incident, run_id, runbook, revision, target, replicas } = plan;
  const { state_hash, current_replicas } = observed;
  const preview = {
    plan: { tenant, team, incident, run_id, runbook, revision, target, replicas },
    observed: { state_hash, current_replicas },
  };
  return { preview, hash: digestOf(preview) };
}

export interface RunbookDispatch {
  plan: RunbookPlan;
  policy: RunbookPolicy;
  observed: DeploymentObservation;
  /** Current, authenticated decision for this request and stage, with canonical identities. */
  approval: {
    id: string;
    hash: string;
    actor: Principal;
    onCall: boolean;
    independent: boolean;
    active: boolean;
    channel: string;
  };
}

export type RunbookPreview = NonNullable<ReturnType<typeof previewRunbook>>;
type Submission = "applied" | "refused";

/** Reconcile the durable (request key, approval binding) before redelivery. For new work,
 * hold the scope's authority fence across current facts and the callback. Only execute()
 * mints the single-purpose grant and submits with the observed deployment version. */
export interface RunbookBroker {
  withSubmission(
    request: EffectRequest,
    signal: AbortSignal,
    dispatch: (
      facts: RunbookDispatch,
      execute: (approved: RunbookPreview) => Promise<Submission>,
    ) => Promise<Submission>,
  ): Promise<Submission>;
}

export function createRunbookEffector(broker: RunbookBroker): Effector {
  const denied: EffectResult = {
    ok: false,
    error: { code: "runbook_refused", message: "Runbook submission was refused" },
    retryable: false,
  };
  return {
    name: "runbook.exec",
    requiresApproval: true,
    guarantee: "idempotent",
    async apply(request, signal) {
      const approval = request.approval;
      const binding = approval?.bindsTo[0];
      if (
        request.effect !== "runbook.exec" ||
        signal.aborted ||
        !request.idempotencyKey ||
        request.authority ||
        !approval?.approvalId ||
        approval.bindsTo.length !== 1 ||
        binding?.name !== "mitigation_plan"
      )
        return denied;
      try {
        const result = await broker.withSubmission(
          request,
          signal,
          async ({ plan, policy, observed, approval: live }, execute) => {
            if (
              signal.aborted ||
              request.runId !== policy.runId ||
              live.id !== approval.approvalId ||
              live.actor.kind !== "user" ||
              !live.actor.id ||
              (request.workItem.requester.kind === "user" &&
                live.actor.id === request.workItem.requester.id) ||
              live.active !== true ||
              live.onCall !== true ||
              live.independent !== true ||
              live.channel !== "web" ||
              live.hash !== binding.hash
            )
              return "refused";
            const checked = previewRunbook(plan, policy, observed);
            return checked?.hash === binding.hash ? execute(checked) : "refused";
          },
        );
        return result === "applied" ? { ok: true, result: { dryRunHash: binding.hash } } : denied;
      } catch {
        return {
          ok: false,
          error: { code: "broker_unavailable", message: "Runbook outcome requires reconciliation" },
          retryable: true,
        };
      }
    },
  };
}
