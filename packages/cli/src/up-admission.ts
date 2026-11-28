/**
 * Team policy floors and budget admission in `factory up` (P2-40a, ADR-0019).
 *
 * - **Compile under the team policy.** The coordinator compiles `.factory/` again whenever the
 *   engine's team policy changed (`CoordinatorOptions.compile`), so a `team_policy.set` reaches
 *   the next run, and a run started between a set and its compile is refused `stale_policy` and
 *   compiled again. `wireAdmission` gives it the compile, the same one `factory up` ran at start
 *   with the policy added: the same documents, agents and effectors.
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
  type CoordinatorOptions,
  compileFactory,
  type FactoryDocument,
  type LoadAgent,
  type Result,
  type TeamPolicyView,
} from "@agentrail/workflow";

export type AdmissionWiring = Required<Pick<CoordinatorOptions, "compile">>;

export function wireAdmission(input: {
  /** `.factory/`'s documents, as `factory up` read them at start. */
  documents: readonly FactoryDocument[];
  /** The agent loader `factory up` compiles with (`agentLoader(factoryDir)`). */
  loadAgent: LoadAgent;
  /** The effector names `factory up` compiles with. */
  effectors: readonly string[];
}): AdmissionWiring {
  const { documents, loadAgent, effectors } = input;
  return {
    compile(policy: TeamPolicyView): Promise<Result<CompiledFactory, CompileError[]>> {
      return compileFactory(documents, {
        loadAgent,
        effectors,
        teamPolicy: policy,
        // The model a stage naming none runs, as the executor picks it (P2-R1 H4).
        harnessModel: defaultHarnessModel,
      });
    },
  };
}
