import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { applyConfig, type Validator } from "@agentrail/config";
import { defaultSeams } from "./defaults.ts";
import type { Io, Outcome } from "./main.ts";
import { validateAndCompile } from "./validate.ts";

export function treeValidator(io: Io): Validator {
  return async (dir) => {
    const policy = join(dir, "team-policy.json");
    const report = await validateAndCompile({
      dir,
      cwd: io.cwd,
      seams: io.seams ?? defaultSeams(),
      ...(existsSync(policy)
        ? { teamPolicy: { source: "team-policy.json", text: readFileSync(policy, "utf8") } }
        : {}),
    });
    if (!report.ok)
      throw new Error(
        report.problems
          .filter((p) => p.severity === "error")
          .map((p) => `${p.file}: ${p.message}`)
          .join("\n"),
      );
  };
}
export type ApplyArgs = { source: string; dir: string; dryRun: boolean; json: boolean };
export async function applyCommand(args: ApplyArgs, io: Io): Promise<Outcome> {
  const result = await applyConfig(
    resolve(io.cwd, args.dir),
    resolve(io.cwd, args.source),
    treeValidator(io),
    args.dryRun,
  );
  if (args.json)
    return {
      code: result.ok ? 0 : 1,
      stdout: `${JSON.stringify(result.ok ? { ok: true, changes: result.value } : result)}\n`,
      stderr: "",
    };
  if (!result.ok) return { code: 1, stdout: "", stderr: `${result.error}\n` };
  return {
    code: 0,
    stdout: result.value.map((c) => `${c.action} ${c.path}\n`).join(""),
    stderr: "",
  };
}
