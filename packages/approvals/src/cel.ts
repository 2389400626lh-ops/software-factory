import {
  builtinVariables,
  type CelVariables,
  type CheckedProgram,
  compile,
  evaluate,
  factoryVariables,
} from "@agentrail/cel";

/**
 * Evaluates a boolean CEL expression against JSON bindings. `compile_error` means the expression
 * itself is broken; `eval_error` means it could not be decided for these bindings (for example,
 * it read a variable the factory doesn't have here). Callers fail closed on `eval_error`.
 */
export type CelPredicate = (
  expression: string,
  bindings: Readonly<Record<string, unknown>>,
) =>
  | { ok: true; value: boolean }
  | { ok: false; code: "compile_error" | "eval_error"; message: string };

/** What approver policies and quorum `when` conditions may read. */
export const approvalCelVariables: CelVariables = {
  work: factoryVariables.work,
  change: builtinVariables.change,
  risk: builtinVariables.risk,
  run: builtinVariables.run,
  approver: builtinVariables.approver,
};

/** The default predicate, over `@agentrail/cel`. Compiled programs are cached per expression. */
export function celPredicate(variables: CelVariables = approvalCelVariables): CelPredicate {
  const cache = new Map<string, CheckedProgram | string>();
  return (expression, bindings) => {
    let program = cache.get(expression);
    if (program === undefined) {
      const compiled = compile(expression, { variables, expect: "bool" });
      program = compiled.ok
        ? compiled.program
        : compiled.errors.map((e) => `${e.line}:${e.column}: ${e.message}`).join("; ");
      cache.set(expression, program);
    }
    if (typeof program === "string") return { ok: false, code: "compile_error", message: program };
    const result = evaluate(program, bindings);
    if (!result.ok) return { ok: false, code: "eval_error", message: result.error.message };
    return { ok: true, value: result.value === true };
  };
}
