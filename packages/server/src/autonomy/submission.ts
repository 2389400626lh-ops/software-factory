import { isDeepStrictEqual } from "node:util";
import { type AutoEffect, type AutoEffectOutcome, createAutonomyFence } from "@agentrail/broker";
import {
  type ApprovalAutoApprovedPayload,
  type Binding,
  type DecisionAuthoritySnapshot,
  type EffectRequestedPayload,
  matchesAutoFence,
  type RiskTier,
  type Sha256,
  validateRef,
} from "@agentrail/contracts";
import type { EventStore, StoreTransaction } from "@agentrail/store";
import type { EffectResult, EffectSubmissionFence } from "@agentrail/workflow";
import type { createAutonomyControls } from "./controls.ts";
import type { createAutonomyControlDomain } from "./domain.ts";

type Job = Required<
  Pick<
    EffectRequestedPayload,
    "runId" | "stage" | "effect" | "idempotencyKey" | "approvalId" | "artifactHash"
  >
> & {
  approvalEventId: string;
  effectEventId: string;
  approval: Pick<ApprovalAutoApprovedPayload, "runId" | "approvalId" | "bindsTo"> & {
    authority?: DecisionAuthoritySnapshot;
  };
};
type Live = {
  fence: NonNullable<EffectRequestedPayload["authority"]>;
  eligible: boolean;
  teamSwitchActive: boolean;
  globalSwitchActive: boolean;
  action: string;
  scopeRiskTier: RiskTier;
  riskTier: RiskTier;
  bindings: Binding[];
};

/** The broker's withAuthority port. Resolve current risk and hash the actual submission inputs
 * under the writer lock. The adapter accepts the pinned inputs before this transaction returns.
 */
export function createAutonomySubmissionAuthority<T>(
  catalog: ReturnType<typeof createAutonomyControlDomain>,
  controls: ReturnType<typeof createAutonomyControls>,
  resolve: (
    tx: StoreTransaction,
    request: EffectRequestedPayload,
  ) => Promise<{
    riskTier: RiskTier;
    bindings: Binding[];
    /** Bounded durable handoff under the coordinator writer lock. */
    accept: (bindings: Binding[], signal: AbortSignal) => Promise<T>;
  }>,
  acceptTimeoutMs = 5_000,
  /** Optional model-withdrawal check evaluated inside the same writer transaction (P5-R2r N1). */
  assertEffect?: (tx: StoreTransaction, request: EffectRequestedPayload) => Promise<boolean | void>,
) {
  return async function withAuthority<R>(
    job: Job,
    work: (live: Live, accept: (bindings: Binding[]) => Promise<T>) => Promise<R>,
    externalSignal?: AbortSignal,
  ): Promise<R> {
    const key = job.approval.authority?.scopeKey;
    const policy = key && catalog.policy(key);
    if (!key || !policy) throw Error("unknown authority scope");
    return controls.withScope(key, async (view, tx) => {
      const approvalEvent = await tx.event(job.approvalEventId),
        effectEvent = await tx.event(job.effectEventId);
      const stream = `run:${job.runId}`;
      if (
        approvalEvent?.type !== "approval.auto_approved" ||
        effectEvent?.type !== "effect.requested" ||
        approvalEvent.stream !== stream ||
        effectEvent.stream !== stream ||
        !policy.authorityNodes.includes(approvalEvent.node) ||
        !policy.authorityNodes.includes(effectEvent.node)
      )
        throw Error("missing authoritative effect or approval");
      const approval = validateRef<ApprovalAutoApprovedPayload>(
        "events.schema.json#/$defs/ApprovalAutoApprovedPayload",
        approvalEvent.payload,
      );
      const effect = validateRef<EffectRequestedPayload>(
        "events.schema.json#/$defs/EffectRequestedPayload",
        effectEvent.payload,
      );
      if (!approval.ok || !effect.ok) throw Error("invalid journaled binding");
      const a = approval.value,
        e = effect.value;
      if (
        e.kind !== "effector" ||
        e.runId !== job.runId ||
        a.runId !== job.runId ||
        e.idempotencyKey !== job.idempotencyKey ||
        e.approvalId !== a.approvalId ||
        job.approvalId !== a.approvalId ||
        job.approval.approvalId !== a.approvalId ||
        e.effect !== job.effect ||
        e.artifactHash !== job.artifactHash ||
        !isDeepStrictEqual(e.stage, job.stage) ||
        !isDeepStrictEqual(a.bindsTo, job.approval.bindsTo) ||
        !isDeepStrictEqual(a.authority, job.approval.authority)
      )
        throw Error("outbox binding mismatch");
      const current = await resolve(tx, e);
      let modelAllowed = true;
      if (assertEffect) {
        try {
          const check = await assertEffect(tx, e);
          if (check === false) modelAllowed = false;
        } catch {
          modelAllowed = false;
        }
      }
      const eligible =
        modelAllowed &&
        !externalSignal?.aborted &&
        view.eligible &&
        matchesAutoFence(a.authority, view.fence, {
          teamActive: view.teamSwitchActive,
          globalActive: view.globalSwitchActive,
        });
      const live = {
        ...view,
        eligible,
        action: policy.scope.action,
        scopeRiskTier: policy.scope.riskTier,
        riskTier: current.riskTier,
        bindings: current.bindings,
      };
      // The acceptance capability is single-use and expires when the writer callback exits.
      // Pin the promise too: even an adapter caller that forgets to await it cannot release
      // the writer lock before acceptance finishes.
      let open = true;
      let submitted: Promise<T> | undefined;
      const accept = (bindings: Binding[]) => {
        if (
          !open ||
          submitted ||
          !eligible ||
          current.riskTier === "high" ||
          current.riskTier !== policy.scope.riskTier ||
          e.effect !== policy.scope.action ||
          !isDeepStrictEqual(bindings, a.bindsTo) ||
          bindings.length !== current.bindings.length ||
          new Set(bindings.map((b) => b.name)).size !== bindings.length ||
          !bindings.some((b) => b.hash === e.artifactHash) ||
          !bindings.every((b) =>
            current.bindings.some((c) => c.name === b.name && c.hash === b.hash),
          )
        )
          throw Error("fenced submission");
        const pinned = structuredClone(bindings);
        const controller = new AbortController();
        const onExternalAbort = () =>
          controller.abort(externalSignal?.reason ?? new Error("submission_aborted"));
        if (externalSignal) {
          if (externalSignal.aborted) onExternalAbort();
          else externalSignal.addEventListener("abort", onExternalAbort, { once: true });
        }
        let timer: ReturnType<typeof setTimeout>;
        const deadline = new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            const error = new Error("accept_timeout_outcome_unknown");
            reject(error);
            controller.abort(error);
          }, acceptTimeoutMs);
        });
        submitted = Promise.race([
          deadline,
          Promise.resolve().then(() => current.accept(pinned, controller.signal)),
        ]).finally(() => {
          clearTimeout(timer);
          externalSignal?.removeEventListener("abort", onExternalAbort);
        });
        return submitted;
      };
      try {
        return await work(live, accept);
      } finally {
        open = false;
        await submitted;
      }
    });
  };
}

/** Bridge P4-10b's broker autonomy fence and submission authority into P4-10a's scheduler port. */
export function createBrokerSubmissionFence(ports: {
  store: Pick<EventStore, "transaction">;
  settleOnce: (
    key: string,
    work: () => Promise<AutoEffectOutcome<EffectResult>>,
  ) => Promise<AutoEffectOutcome<EffectResult>>;
  withAuthority: ReturnType<typeof createAutonomySubmissionAuthority<EffectResult>>;
}): EffectSubmissionFence {
  return {
    async submit(request, signal) {
      const fence = createAutonomyFence<EffectResult>({
        settleOnce: ports.settleOnce,
        withAuthority: (job, work) => ports.withAuthority(job, work, signal),
      });
      const approval = request.approval;
      if (!approval) {
        return {
          ok: false,
          error: {
            code: "missing_authority_or_binding",
            message: "Automatic submission requires a recorded approval.",
          },
        };
      }
      const stream = `run:${request.runId}`;
      const streamEvents = (await ports.store.transaction((tx) => tx.history())).filter(
        (ev) => ev.stream === stream,
      );
      const approvalEvent = streamEvents.findLast(
        (ev) =>
          ev.type === "approval.auto_approved" &&
          (ev.payload as { approvalId?: string } | undefined)?.approvalId === approval.approvalId,
      );
      const effectEvent = streamEvents.findLast(
        (ev) =>
          ev.type === "effect.requested" &&
          (ev.payload as { idempotencyKey?: string } | undefined)?.idempotencyKey ===
            request.idempotencyKey,
      );
      if (!approvalEvent || !effectEvent) {
        return {
          ok: false,
          error: {
            code: "missing_authority_or_binding",
            message: "Missing journaled auto-approval or effect request.",
          },
        };
      }
      const effectPayload = effectEvent.payload as EffectRequestedPayload;
      const inputBinding = approval.bindsTo.find((b) => b.hash === request.artifactHash);
      if (!inputBinding) {
        return {
          ok: false,
          error: {
            code: "missing_authority_or_binding",
            message: "Approval binding does not match effect artifact hash.",
          },
        };
      }
      const autoJob: AutoEffect = {
        runId: request.runId,
        stage: request.stage,
        effect: effectPayload.effect,
        idempotencyKey: request.idempotencyKey,
        effectEventId: effectEvent.id,
        approvalEventId: approvalEvent.id,
        inputName: inputBinding.name,
        artifactHash: request.artifactHash,
        approvalId: approval.approvalId,
        approval: {
          approvalId: approval.approvalId,
          runId: request.runId,
          bindsTo: approval.bindsTo,
          authority: request.authority,
        },
      };
      const outcome = await fence.submit(autoJob);
      if (outcome.type === "effect.submitted") {
        return { ok: true, value: outcome.value };
      }
      if (outcome.type === "effect.fenced") {
        return {
          ok: true,
          value: {
            status: "awaiting_human",
            revokedApprovalId: outcome.payload.approvalId,
            humanApprovalId: outcome.payload.humanApprovalId,
            artifactHash: outcome.payload.artifactHash as Sha256,
          },
        };
      }
      return {
        ok: false,
        error: {
          code: outcome.reason,
          message: "Automatic submission requires an authoritative grant and binding.",
        },
      };
    },
  };
}
