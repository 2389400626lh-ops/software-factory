/** Harness factories over the exec drivers (packages/harness). */
import {
  claudeCodeProtocol,
  codexProtocol,
  createExecDriver,
  type ExecDriverOptions,
  type ExecProtocol,
  opencodeProtocol,
  piProtocol,
  sandboxProcessRunner,
} from "@agentrail/harness";
import type { HarnessFactory } from "./executor.ts";

/** Factory defaults used both for the harness command and the run's model grant. */
export function defaultHarnessModel(harness: string): string | undefined {
  if (harness === "claude-code") return "anthropic/claude-sonnet-5-5";
  if (harness === "codex") return "openai/gpt-6.2";
  if (harness === "opencode") return "anthropic/claude-sonnet-5-5";
  if (harness === "pi") return "anthropic/claude-sonnet-5-5";
  return undefined;
}

export type ExecHarnessOptions = Pick<
  ExecDriverOptions,
  "command" | "extraEnv" | "timing" | "clock"
>;

/** A factory that runs `protocol`'s CLI in the attempt's sandbox. */
export function execHarness(
  protocol: ExecProtocol,
  options: ExecHarnessOptions = {},
): HarnessFactory {
  return async ({ sandbox, root }) => ({
    ok: true,
    value: createExecDriver({
      protocol,
      runner: sandboxProcessRunner(sandbox, { root }),
      ...options,
    }),
  });
}

/** Claude Code, Codex, OpenCode and Pi through their exec drivers, by harness name. */
export function defaultHarnesses(): Record<string, HarnessFactory> {
  return {
    "claude-code": execHarness(claudeCodeProtocol()),
    codex: execHarness(codexProtocol()),
    opencode: execHarness(opencodeProtocol()),
    pi: execHarness(piProtocol()),
  };
}
