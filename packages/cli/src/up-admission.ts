/**
 * Team policy floors and budget admission in `factory up` (P2-40a, ADR-0019).
 *
 * - **Compile under the team policy.** The coordinator compiles `.factory/` again whenever the
 *   engine's team policy changed (`CoordinatorOptions.compile`), so a `team_policy.set` reaches
 *   the next run, and a run started between a set and its compile is refused `stale_policy` and
 *   compiled again. `wireAdmission` gives it the compile, the same one `factory up` ran at start
 *   with the policy added: the same documents, agents and effectors.
 * - **One compile under a policy** (P2-R1 M1): `compileUnderPolicy` is that compile, and
 *   `factory validate --team-policy` compiles with it too, so the two agree by construction: the
 *   same template selection (the built-in workflows are compiled whether or not anything uses
 *   them, as on the coordinator), the same effectors (`effectorNames`), and the harness registry.
 * - **Admission** needs no wiring: `budgetPolicy()` from @agentrail/budgets admits, and the
 *   engine's budget book is part of its run domain. In team mode the engine reads the team policy
 *   through its `teamPolicy` option, the view of P2-47's policy domain (`wirePolicy`).
 *
 * The lead calls it in `up-agents.ts` where the coordinator is created:
 *
 * ```ts
 * const admission = wireAdmission({ documents, loadAgent: agentLoader(factoryDir), effectors });
 * const coordinator = createCoordinator({ engine, factory, estimator, history, scheduler, ...admission });
 * ```
 */
import { defaultHarnessModel } from "@agentrail/agent-stage";
import {
  type CompiledFactory,
  type CompileError,
  type CompileOptions,
  type CoordinatorOptions,
  compileFactory,
  type FactoryDocument,
  type LoadAgent,
  type Result,
  type TeamPolicyView,
} from "@agentrail/workflow";
import { LINEAR_EFFECTOR_SHAPES } from "../../linear/src/index.ts";
import { EFFECTOR_SHAPES } from "./up-agents.ts";

export type AdmissionWiring = Required<Pick<CoordinatorOptions, "compile">>;

export type AdmissionInput = {
  /** `.factory/`'s documents, as `factory up` read them at start. */
  documents: readonly FactoryDocument[];
  /** The agent loader `factory up` compiles with (`agentLoader(factoryDir)`). */
  loadAgent: LoadAgent;
  /** The effector names `factory up` compiles with (`effectorNames`). */
  effectors: readonly string[];
};

/**
 * The effector names `factory up` compiles with: GitHub's, and Linear's where factory.yaml
 * configures Linear (P2-34), as `up-agents.ts` chooses them.
 */
export function effectorNames(documents: readonly FactoryDocument[]): string[] {
  const factory = documents.find((d) => (d.data as { kind?: unknown } | null)?.kind === "Factory")
    ?.data as { spec?: { integrations?: { linear?: unknown } } } | undefined;
  const extra = factory?.spec?.integrations?.linear ? LINEAR_EFFECTOR_SHAPES : [];
  return [...EFFECTOR_SHAPES, ...extra].map((e) => e.name);
}

/**
 * The coordinator's compile under a team policy (P2-R1 M1): `factory up`'s documents, agents and
 * effectors, the built-in templates as compile includes them by default, and the harness registry
 * the executor picks a stage's model from when no layer names one (P2-R1 H4). `report` only
 * names the policy in messages and hears each raise, for `factory validate`; it changes nothing
 * compile decides.
 */
export function compileUnderPolicy(
  input: AdmissionInput,
  policy: TeamPolicyView,
  report: Pick<CompileOptions, "onFloor" | "policyLabel"> = {},
): Promise<Result<CompiledFactory, CompileError[]>> {
  return compileFactory(input.documents, {
    loadAgent: input.loadAgent,
    effectors: input.effectors,
    teamPolicy: policy,
    harnessModel: defaultHarnessModel,
    ...(report.onFloor === undefined ? {} : { onFloor: report.onFloor }),
    ...(report.policyLabel === undefined ? {} : { policyLabel: report.policyLabel }),
  });
}

export function wireAdmission(input: AdmissionInput): AdmissionWiring {
  return { compile: (policy: TeamPolicyView) => compileUnderPolicy(input, policy) };
}
