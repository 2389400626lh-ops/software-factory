/**
 * The `Coordinator` (contract.ts) over the workflow engine: what the server and intake call.
 *
 * - `submitWorkItem` picks the workflow (the request's, else the intake mapping for the source
 *   type, else the default), pins its configuration in the blob store, and records
 *   `work_item.created` and `run.created` in the run's stream in one transaction. Ids are derived
 *   from the dedupe key, so a second request with the same key is a duplicate of the first run,
 *   and a retried delivery is the same command (the core engine's receipt answers it).
 * - `act` previews the action against the run as it stands to say why it would be refused (an
 *   `ActionRefusal` code), then records it under `act:<run>:<key>`; the decider checks again
 *   under the writer lock, so a race is refused the same way.
 * - `estimate` hands the workflow's shape and the ledger's history to the `CostEstimator`.
 */
import {
  type ApprovalChannel,
  type DirectoryAuthentication,
  type IntakeEventReceivedPayload,
  type LedgerEntry,
  type Principal,
  type RunActionRequest,
  validate,
  validateRef,
  type WorkItem,
} from "@agentrail/contracts";
import type { Json } from "@agentrail/core";
import { sha256Hex } from "./canonical.ts";
import type { CompiledFactory, CompiledWorkflow } from "./compile.ts";
import type {
  Coordinator,
  CostEstimator,
  EstimateInput,
  Result,
  WorkItemAccepted,
  WorkItemRequest,
} from "./contract.ts";
import type { RunCommand } from "./decide.ts";
import { SYSTEM } from "./domain.ts";
import { runStream, userActor, type WorkflowEngine } from "./engine.ts";

export type CoordinatorOptions = {
  engine: WorkflowEngine;
  factory: CompiledFactory;
  estimator: CostEstimator;
  /** Finished runs, for the estimate. */
  history?: () => Promise<LedgerEntry[]>;
  /** Woken after each accepted command; told which gates a person asked to re-run. */
  scheduler?: { kick(): void; rerun(passId: string, gates: string[]): void };
  /** The workflow when neither the request nor the intake mapping names one. */
  defaultWorkflow?: string;
};

/** `w_<32 hex>` for a dedupe key. */
export function workItemIdFor(dedupeKey: string) {
  return `w_${sha256Hex(`work_item:${dedupeKey}`).slice(0, 32)}`;
}
/** `r_<32 hex>`: the run a work item starts. */
export function runIdFor(dedupeKey: string) {
  return `r_${sha256Hex(`run:${dedupeKey}`).slice(0, 32)}`;
}

const fail = <T>(code: string, message: string): Result<T> => ({
  ok: false,
  error: { code, message },
});
const errorText = (e: unknown) => (e instanceof Error ? e.message : String(e));

/**
 * The WorkItem schema wants a dotted source type (`github.issue`); the contract also names `web`
 * and `cron`, which become `factory.web` and `factory.cron`.
 */
export function sourceType(type: string): string {
  return type.includes(".") ? type : `factory.${type}`;
}

function jsonType(v: unknown) {
  return Array.isArray(v) ? "array" : v === null ? "null" : typeof v;
}

export type ReviewDelivery = {
  channel: ApprovalChannel;
  reviewApprovalId?: string;
  /**
   * What the server proved about the caller (ADR-0015), attached by trusted code only. In team
   * mode the decider refuses an action without it, or with one that no longer names the actor.
   */
  authenticatedBy?: DirectoryAuthentication;
};
export type WorkflowCoordinator = Coordinator & {
  finishReviews(runId: string, approvalId: string): Promise<void>;
};

export function createCoordinator(options: CoordinatorOptions): WorkflowCoordinator {
  const { engine, factory } = options;

  function workflowFor(request: WorkItemRequest): Result<CompiledWorkflow> {
    const named =
      request.workflow ??
      factory.intake.find((i) => i.type === request.source.type)?.workflow ??
      options.defaultWorkflow ??
      "dev.issue-to-pr";
    const [name, version] = named.split("@") as [string, string | undefined];
    const found = factory.get(name, version === undefined ? undefined : Number(version));
    return found
      ? { ok: true, value: found }
      : fail("unknown_workflow", `no workflow ${named} in this factory`);
  }

  function paramsFor(
    config: CompiledWorkflow,
    given: Record<string, unknown> | undefined,
  ): Result<Record<string, unknown>> {
    const declared = config.definition.spec.params ?? {};
    for (const [key, value] of Object.entries(given ?? {})) {
      if (!(key in declared))
        return fail("invalid_params", `the workflow declares no parameter ${key}`);
      if (jsonType(value) !== jsonType(declared[key]))
        return fail(
          "invalid_params",
          `parameter ${key} must be ${jsonType(declared[key])}, not ${jsonType(value)}`,
        );
    }
    return { ok: true, value: given ?? {} };
  }

  return {
    async submitWorkItem(request): Promise<Result<WorkItemAccepted>> {
      try {
        const workflow = workflowFor(request);
        if (!workflow.ok) return workflow;
        const config = workflow.value;
        const params = paramsFor(config, request.params);
        if (!params.ok) return params;
        const registered = await engine.register(config);
        if (!registered.ok) return registered;
        const workItemId = workItemIdFor(request.dedupeKey);
        const runId = runIdFor(request.dedupeKey);
        const workItem: Omit<WorkItem, "createdAt"> = {
          id: workItemId,
          title: request.title,
          ...(request.body === undefined ? {} : { body: request.body }),
          source: {
            type: sourceType(request.source.type),
            ...(request.source.externalId === undefined
              ? {}
              : { externalId: request.source.externalId }),
            ...(request.source.url === undefined ? {} : { url: request.source.url }),
          },
          requester: request.requester,
          domain: config.definition.metadata.domain ?? "software",
          ...(request.repo === undefined ? {} : { repo: request.repo }),
          ...(request.labels === undefined ? {} : { labels: request.labels }),
          dedupeKey: request.dedupeKey,
          ...(Object.keys(params.value).length === 0 ? {} : { params: params.value }),
        };
        const checked = validate("WorkItem", { ...workItem, createdAt: new Date(0).toISOString() });
        if (!checked.ok)
          return fail(
            "invalid_work_item",
            `${checked.errors[0]?.pointer || "/"} ${checked.errors[0]?.message ?? ""}`,
          );
        const body: RunCommand = {
          type: "submit",
          runId,
          workItem,
          template: config.pin,
          configDigest: config.configDigest,
          ...(Object.keys(params.value).length === 0 ? {} : { params: params.value }),
          initiator: request.requester,
        };
        const result = await engine.handle({
          key: `submit:${request.dedupeKey}:${request.source.deliveryId}`,
          stream: runStream(runId),
          actor: SYSTEM.intake,
          body: body as unknown as Json,
        });
        if (!result.ok) return fail("submit_failed", result.error);
        options.scheduler?.kick();
        return { ok: true, value: { workItemId, runId, duplicate: result.ids.length === 0 } };
      } catch (error) {
        return fail("submit_failed", errorText(error));
      }
    },

    async recordIntake(payload: IntakeEventReceivedPayload): Promise<Result<void>> {
      const checked = validateRef("events.schema.json#/$defs/IntakeEventReceivedPayload", payload);
      if (!checked.ok)
        return fail(
          "invalid_intake",
          `${checked.errors[0]?.pointer || "/"} ${checked.errors[0]?.message ?? ""}`,
        );
      try {
        const result = await engine.handle({
          key: `intake:${payload.deliveryId}`,
          stream: "intake",
          actor: SYSTEM.intake,
          body: { type: "intake", payload } as unknown as Json,
        });
        return result.ok ? { ok: true, value: undefined } : fail("intake_failed", result.error);
      } catch (error) {
        return fail("invalid_intake", errorText(error));
      }
    },

    async act(
      runId: string,
      action: RunActionRequest,
      actor: Principal,
      key: string,
      via?: ReviewDelivery,
    ): Promise<Result<void>> {
      try {
        if (actor.kind !== "user") return fail("not_eligible", "Only a person can act on a run.");
        const envelope = userActor(actor);
        const body: RunCommand = {
          type: "action",
          action,
          actor,
          ...(via
            ? {
                channel: via.channel,
                ...(via.reviewApprovalId ? { reviewApprovalId: via.reviewApprovalId } : {}),
                ...(via.authenticatedBy ? { authenticatedBy: via.authenticatedBy } : {}),
              }
            : {}),
        };
        const before = await engine.view(runId);
        if (!before) return fail("not_applicable", `There is no run ${runId}.`);
        const command = {
          key: `act:${runId}:${key}`,
          stream: runStream(runId),
          actor: envelope,
          body: body as unknown as Json,
        };
        const preview = await engine.preview(runId, body, envelope);
        if ("refusal" in preview) {
          // A retried submission of an action that already landed is answered by its receipt.
          const replay = await engine.core.handle(command);
          if (replay.ok && replay.ids.length > 0) return { ok: true, value: undefined };
          return fail(preview.refusal.code, preview.refusal.message);
        }
        const result = await engine.handle(command);
        if (!result.ok)
          return fail(
            "not_applicable",
            result.error === "key-conflict"
              ? "That idempotency key was used for another action."
              : result.error,
          );
        if (result.ids.length === 0) {
          const again = await engine.preview(runId, body, envelope);
          return "refusal" in again
            ? fail(again.refusal.code, again.refusal.message)
            : fail("not_applicable", "The action was refused when it was first submitted.");
        }
        if (action.kind === "rerun_gate") {
          // The new pass bypasses the cache: for the gate named, or (none named) for every gate.
          const after = await engine.view(runId);
          if (after?.lastPassId)
            options.scheduler?.rerun(
              after.lastPassId,
              action.gate === undefined ? [] : [action.gate],
            );
        }
        options.scheduler?.kick();
        return { ok: true, value: undefined };
      } catch (error) {
        return fail("act_failed", errorText(error));
      }
    },

    async finishReviews(runId, approvalId) {
      const result = await engine.handle({
        key: `finish-reviews:${approvalId}`,
        stream: runStream(runId),
        actor: SYSTEM.coordinator,
        body: { type: "finish_reviews", approvalId },
      });
      if (!result.ok) throw Error(result.error);
      options.scheduler?.kick();
    },

    async estimate(request) {
      try {
        const workflow = workflowFor(request);
        if (!workflow.ok) return workflow;
        const config = workflow.value;
        const defaults = config.definition.spec.defaults ?? {};
        const stages: EstimateInput["stages"] = config.definition.spec.stages.map((s) => {
          if (s.kind !== "agent") return { id: s.id, kind: s.kind };
          const agent = config.agents[s.agent ?? s.id];
          const harness =
            s.harness ?? agent?.meta.harness ?? defaults.harness ?? config.factoryDefaults.harness;
          const model =
            s.model ?? agent?.meta.model ?? defaults.model ?? config.factoryDefaults.model;
          return {
            id: s.id,
            kind: s.kind,
            ...(harness === undefined ? {} : { harness }),
            ...(model === undefined ? {} : { model }),
          };
        });
        const history = (await options.history?.()) ?? [];
        const estimate = options.estimator.estimate({
          workflow: config.pin,
          stages,
          workItem: {
            ...(request.repo === undefined ? {} : { repo: request.repo }),
            ...(request.labels === undefined ? {} : { labels: request.labels }),
          },
          history,
        });
        return { ok: true, value: estimate };
      } catch (error) {
        return fail("estimate_failed", errorText(error));
      }
    },
  };
}
