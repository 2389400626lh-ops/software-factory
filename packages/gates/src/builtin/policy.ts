/**
 * policy: a CEL expression (`pass_when`) over the change, the work item and the run.
 *
 * True passes; false fails with the gate's `message`. An expression that doesn't compile, or
 * that fails while it runs (it read a field that isn't there), is an `error`: the policy itself
 * is broken, and a mandatory gate then fails closed. Rego policies run as a `command` gate
 * through conftest, not here.
 */
import type { CelVariables } from "@agentrail/cel";
import type { CacheAwareEvaluator } from "../cache.ts";
import type { GateContext, GateOutcome } from "../contract.ts";
import { failureFingerprint } from "../fingerprint.ts";
import { oneLine } from "../text.ts";
import {
  changeBinding,
  changeVariables,
  checkCel,
  workBinding,
  workVariables,
} from "./cel-scope.ts";

/**
 * More variables for the expression, beyond `change` and `work`: `risk`, `run`, `params`, a
 * runner, artifacts. A name given here replaces the default of the same name, so a caller that
 * holds the whole WorkItem can bind `work` in full.
 */
export type PolicyScope = {
  /** Declarations, as @agentrail/cel takes them. */
  variables?: CelVariables;
  /** Values. A declared variable with no value is an error only if the expression reads it. */
  bindings?: Readonly<Record<string, unknown>>;
};

export type PolicyEvaluatorOptions = {
  /** Called once per evaluation. */
  scope?: (ctx: GateContext) => PolicyScope | Promise<PolicyScope>;
};

const error = (summary: string, detail?: string): GateOutcome => ({
  result: "error",
  summary,
  ...(detail !== undefined ? { detail } : {}),
});

export function createPolicyEvaluator(options: PolicyEvaluatorOptions = {}): CacheAwareEvaluator {
  return {
    kinds: ["policy"],
    tier: "static",
    // With an injected scope the result depends on more than the change and the definition.
    cache: options.scope ? "never" : "always",
    async evaluate(ctx) {
      const spec = ctx.gate.spec as { pass_when?: unknown; message?: unknown };
      const expression = spec.pass_when;
      if (typeof expression !== "string" || expression.trim() === "") {
        return error("The policy gate has no `pass_when` expression");
      }
      const extra = (await options.scope?.(ctx)) ?? {};
      const work = workVariables();
      const variables: CelVariables = {
        change: changeVariables,
        ...work.variables,
        ...extra.variables,
      };
      const ownWork = workBinding(ctx.change);
      const bindings = {
        change: changeBinding(ctx.change),
        ...(ownWork ? { work: ownWork } : {}),
        ...extra.bindings,
      };

      const checked = checkCel(expression, variables, bindings);
      if (!checked.ok) {
        const lines = [checked.message, "", `pass_when: ${expression}`];
        const opened = work.open.filter((path) => expression.includes(path));
        if (opened.length > 0) {
          lines.push(
            "",
            `${opened.join(", ")} has an open type in its schema, and the CEL engine has no \`dyn\` yet, so it can't be read.`,
          );
        }
        return error(
          checked.stage === "compile"
            ? "The policy expression does not compile"
            : `The policy expression could not be evaluated: ${oneLine(checked.message, 160)}`,
          lines.join("\n"),
        );
      }
      if (checked.value) return { result: "pass", summary: "Policy satisfied" };
      const message =
        typeof spec.message === "string" && spec.message.trim() !== ""
          ? oneLine(spec.message)
          : `Policy not satisfied: ${oneLine(expression, 200)}`;
      return {
        result: "fail",
        summary: message,
        detail: `pass_when: ${expression}`,
        findings: [{ severity: "medium", message }],
        // The same policy failing again is the same failure.
        fingerprint: await failureFingerprint(ctx.gate.name, [expression]),
      };
    },
  };
}
