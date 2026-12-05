import type { Effector, EffectRequest, EffectResult } from "@agentrail/workflow";
import { readManifest, sameTarget, type TerraformTarget } from "./artifact.ts";
import { type PlanTools, planDigest, verifySavedPlan } from "./policy.ts";

export type { SavedPlanArtifact, TerraformTarget } from "./artifact.ts";
export {
  createDevOpsGateEvaluator,
  type DependencyLocks,
  inspectPlanFloor,
  type PlanTools,
  planDigest,
  prepareTerraformPlan,
  type SavedPlanGateInput,
  type TerraformPlanningOptions,
  verifySavedPlan,
} from "./policy.ts";

type Intent = {
  window: EffectRequest["stage"];
  overrideId?: string;
  runId: string;
  stage: EffectRequest["stage"];
  planHash: string;
  binaryHash: string;
  jsonHash: string;
};
type GrantResult = { ok: true; grantId: string } | { ok: false; error: string };
type Scope = {
  grantId: string;
  account: string;
  workspace: string;
  hosts: string[];
  expiresAt: number;
  binaryHash: string;
};
export type TerraformApplyOptions<C> = {
  /** Fetch immutable artifacts by digest. Plan manifests and lock provenance are
   * verifier-owned; never load a path supplied by a work item or an agent. */
  read(hash: string): Promise<Uint8Array | undefined>;
  verifier: PlanTools;
  /** Live coordinates from the target and the actual locked provider/module installation. */
  current(): Promise<TerraformTarget>;
  broker: {
    lookup(intent: Intent): Promise<GrantResult | undefined>;
    submit(
      intent: Intent,
      execute: (credential: C, scope: Scope) => Promise<void>,
    ): Promise<GrantResult>;
  };
  /** Launch in the bound isolated sandbox. Mount these exact bytes read-only in its
   * private working directory. Use an argv exec with a clean Terraform environment,
   * the checked provider installation and provider-only network policy. Reject nonzero exit. */
  run(
    argv: readonly string[],
    files: Readonly<Record<string, Uint8Array>>,
    credential: C,
    scope: Scope,
    signal: AbortSignal,
  ): Promise<void>;
};
const fail = (code: string): EffectResult => ({
  ok: false,
  error: { code, message: code },
  retryable: code === "outcome_unknown",
});
export function createTerraformApplyEffector<C>(options: TerraformApplyOptions<C>): Effector {
  return {
    name: "terraform.apply",
    requiresApproval: true,
    guarantee: "idempotent",
    async apply(request, signal) {
      try {
        const binding = request.approval?.bindsTo.find((b) => b.name === "plan");
        const scope = request.calendar?.scope;
        if (
          !binding ||
          !scope ||
          scope.planHash !== binding.hash ||
          scope.runId !== request.runId ||
          scope.effect !== request.effect ||
          scope.stage.id !== "window" ||
          scope.stage.branch !== request.stage.branch ||
          scope.stage.iteration !== request.stage.iteration ||
          request.stage.id !== "apply" ||
          request.effect !== "terraform.apply" ||
          signal.aborted
        )
          return fail("invalid_apply");
        const artifact = await options.read(binding.hash);
        if (!artifact || planDigest(artifact) !== binding.hash) return fail("plan_hash_mismatch");
        const plan = readManifest(artifact);
        if (!plan) return fail("invalid_manifest");
        const intent = {
          runId: request.runId,
          stage: request.stage,
          window: scope.stage,
          ...(request.calendar?.overrideId && { overrideId: request.calendar.overrideId }),
          planHash: binding.hash,
          binaryHash: plan.binary_hash,
          jsonHash: plan.json_hash,
        };
        const outcome = (result: GrantResult): EffectResult =>
          result.ok
            ? {
                ok: true,
                result: {
                  grantId: result.grantId,
                  planHash: intent.planHash,
                  binaryHash: intent.binaryHash,
                  jsonHash: intent.jsonHash,
                },
              }
            : fail(result.error);
        const prior = await options.broker.lookup(intent);
        if (prior) return outcome(prior);
        const saved = await options.read(plan.binary_hash);
        if (!saved || planDigest(saved) !== plan.binary_hash) return fail("binary_hash_mismatch");
        const binary = Uint8Array.from(saved);
        const checked = await verifySavedPlan(binary, options.verifier, intent);
        if (!checked.ok) return fail(checked.gate);
        if (!sameTarget(plan, await options.current()) || signal.aborted) return fail("plan_drift");
        const result = await options.broker.submit(intent, async (credential, grant) => {
          if (
            grant.account !== plan.account ||
            grant.workspace !== plan.workspace ||
            grant.binaryHash !== checked.binaryHash ||
            signal.aborted
          )
            throw Error("Grant scope mismatch");
          await options.run(
            ["terraform", "apply", "saved.tfplan"],
            { "saved.tfplan": binary },
            credential,
            grant,
            signal,
          );
        });
        return outcome(result);
      } catch {
        return fail("apply_unavailable");
      }
    },
  };
}
