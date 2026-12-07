import { describe, expect, it } from "vitest";
import { CheckScriptError, isScriptExitFailure } from "../src/checks.ts";
import { RunnerPrepareError } from "../src/failures.ts";

const exit = (code: number, message = `pnpm failed (${code}): boom`) =>
  Object.assign(new Error(message), { exitCode: code });

describe("check failure classification", () => {
  it("treats ordinary non-zero exits as script failures", () => {
    expect(isScriptExitFailure(exit(1))).toBe(true);
    expect(isScriptExitFailure(exit(2), "host")).toBe(true);
    expect(isScriptExitFailure(exit(125), "host")).toBe(true);
  });

  it("excludes environment failures, signals and Docker's own errors", () => {
    expect(isScriptExitFailure(exit(126))).toBe(false);
    expect(isScriptExitFailure(exit(127))).toBe(false);
    expect(isScriptExitFailure(exit(137))).toBe(false);
    expect(isScriptExitFailure(exit(125), "docker")).toBe(false);
    expect(isScriptExitFailure(exit(124), "docker")).toBe(true);
    expect(isScriptExitFailure(new RunnerPrepareError("checks_failed"))).toBe(false);
    expect(isScriptExitFailure(new Error("pnpm failed (ENOENT): spawn"))).toBe(false);
  });

  it("only trusts an exit code at the start of an error message", () => {
    expect(isScriptExitFailure(new Error("pnpm failed (1): boom"))).toBe(true);
    // A nested tool's message inside stderr must not make a signal kill look repairable.
    expect(isScriptExitFailure(new Error("pnpm failed (SIGKILL): turbo task failed (1): x"))).toBe(
      false,
    );
  });

  it("keeps the script, exit code and output of a failed check", () => {
    const error = new CheckScriptError(
      "test",
      "host",
      Object.assign(exit(1), { output: "1 failed" }),
    );
    expect(error).toMatchObject({ script: "test", mode: "host", exitCode: 1, output: "1 failed" });
    expect(isScriptExitFailure(error)).toBe(true);
  });
});
