import { compile, evaluate, fromValue, toVariables } from "@agentrail/cel";
import type { GateContext, GateEvaluator } from "@agentrail/gates";
import { VerifierError } from "./checkout.ts";
import { inExecution, RUNNER_IMAGE_HINT } from "./workspace.ts";

export function shellQuote(arg: string) {
  return `'${arg.replaceAll("'", "'\\''")}'`;
}

function render(template: string, bindings: Record<string, unknown>): string {
  const expression = /\{\{([\s\S]*?)\}\}/g;
  const literals = template.replace(expression, "");
  if (literals.includes("{{") || literals.includes("}}")) {
    throw new VerifierError("Malformed command template");
  }
  const { variables } = toVariables(
    Object.fromEntries(Object.entries(bindings).map(([name, value]) => [name, fromValue(value)])),
  );
  return template.replace(expression, (_match, source: string) => {
    const compiled = compile(source.trim(), { variables, expect: "any" });
    if (!compiled.ok) throw new VerifierError("Invalid CEL in command template");
    const result = evaluate(compiled.program, bindings);
    if (!result.ok || !["string", "number", "bigint", "boolean"].includes(typeof result.value)) {
      throw new VerifierError("Command template must resolve to a scalar value");
    }
    return String(result.value);
  });
}

export function createCommandEvaluator(
  options: {
    /** Trusted shell fragments only. The resolved runner is always provided separately. */
    bindings?: (context: GateContext) => Record<string, unknown>;
  } = {},
): GateEvaluator {
  return {
    kinds: ["command"],
    tier: "execution",
    evaluate(ctx) {
      return inExecution(ctx, async (workspace, signal) => {
        const spec = ctx.gate.spec;
        if (spec.kind !== "command" || !("run" in spec) || typeof spec.run !== "string") {
          throw new VerifierError("Command gate requires a run template");
        }
        const reproduce = render(spec.run, {
          ...options.bindings?.(ctx),
          runner: { verify_commands: workspace.verifyCommands ?? {} },
        });
        if (!reproduce.trim())
          throw new VerifierError("Command template resolved to an empty command");
        const result = await workspace.exec(
          "head",
          {
            argv: ["/bin/sh", "-c", reproduce],
            timeoutMs: ctx.gate.timeoutMs,
          },
          signal,
        );
        if (result.reason === "timeout")
          return { result: "fail", summary: "Command timed out", reproduce };
        if (result.reason !== "exit")
          return { result: "error", summary: "Command did not exit normally", reproduce };
        return {
          result: result.code === 0 ? "pass" : "fail",
          summary:
            result.code === 126 || result.code === 127
              ? `Command exited with code ${result.code}. ${RUNNER_IMAGE_HINT}.`
              : `Command exited with code ${result.code}`,
          reproduce,
          metrics: { durationMs: result.durationMs },
        };
      });
    },
  };
}
