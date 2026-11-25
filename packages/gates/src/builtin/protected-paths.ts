/**
 * builtin.protected_paths: the change touches no protected path (§5.5).
 *
 * Globs come from the gate's `paths`, from `paths_file` (one glob per line, relative to
 * `.factory/`), or both. With neither, the default set applies. The paths file is read at the
 * change's base revision, never its head: a change must not be able to unprotect a path in the
 * same commit that edits it.
 */
import { reproduceDiff, touchedPaths } from "../change.ts";
import type { GateContext, GateEvaluator, GateFinding, GateOutcome } from "../contract.ts";
import { failureFingerprint } from "../fingerprint.ts";
import { firstMatch, parseGlobs } from "../glob.ts";
import { plural } from "../text.ts";

/**
 * Used when a gate sets neither `paths` nor `paths_file` (§5.5: auth, billing, migrations,
 * infra, CI config, and `.factory/` itself). The four directory names match at any depth, since
 * monorepos keep them under a package; CI config and `.factory/` are at the repository root.
 */
export const DEFAULT_PROTECTED_PATHS: readonly string[] = [
  "**/auth/**",
  "**/billing/**",
  "**/migrations/**",
  "**/infra/**",
  ".github/workflows/**",
  ".github/actions/**",
  ".gitlab-ci.yml",
  ".circleci/**",
  ".buildkite/**",
  "Jenkinsfile",
  "azure-pipelines.yml",
  ".factory/**",
];

const MAX_FINDINGS = 50;

type ProtectedPathsFields = { paths?: unknown; paths_file?: unknown };

const error = (summary: string, detail?: string): GateOutcome => ({
  result: "error",
  summary,
  ...(detail !== undefined ? { detail } : {}),
});

/** Globs from a paths file: one per line; blank lines and `#` comments are skipped. */
export function parsePathsFile(text: string): string[] {
  return text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line !== "" && !line.startsWith("#"));
}

async function patternsOf(
  ctx: GateContext,
): Promise<{ ok: true; patterns: string[] } | { ok: false; outcome: GateOutcome }> {
  const spec = ctx.gate.spec as ProtectedPathsFields;
  const patterns: string[] = [];
  if (spec.paths !== undefined) {
    if (!Array.isArray(spec.paths) || spec.paths.some((p) => typeof p !== "string")) {
      return { ok: false, outcome: error("`paths` must be a list of globs") };
    }
    patterns.push(...(spec.paths as string[]));
  }
  if (spec.paths_file !== undefined) {
    const file = spec.paths_file;
    if (typeof file !== "string" || file === "" || file.startsWith("/")) {
      return { ok: false, outcome: error("`paths_file` must be a path relative to .factory/") };
    }
    if (file.split("/").includes("..")) {
      return { ok: false, outcome: error("`paths_file` must stay inside .factory/") };
    }
    const path = `.factory/${file}`;
    const bytes = await ctx.reader.readFile("base", path);
    if (bytes === null) {
      // Fail closed: without the file the gate can't know what is protected.
      return {
        ok: false,
        outcome: error(`${path} does not exist at the base revision (${ctx.change.base.ref})`),
      };
    }
    patterns.push(...parsePathsFile(new TextDecoder().decode(bytes)));
  }
  if (spec.paths === undefined && spec.paths_file === undefined) {
    patterns.push(...DEFAULT_PROTECTED_PATHS);
  }
  return { ok: true, patterns: [...new Set(patterns)] };
}

export function createProtectedPathsEvaluator(): GateEvaluator {
  return {
    kinds: ["builtin.protected_paths"],
    tier: "static",
    async evaluate(ctx) {
      const source = await patternsOf(ctx);
      if (!source.ok) return source.outcome;
      const { globs, invalid } = parseGlobs(source.patterns);
      if (invalid.length > 0) {
        // A glob the gate can't read is a path it silently doesn't protect. Fail closed.
        return error(
          `${plural(invalid.length, "protected-path glob")} could not be read`,
          invalid.map((i) => `${i.pattern}: ${i.error}`).join("\n"),
        );
      }
      if (globs.length === 0) return error("No protected paths are configured");

      const hits: Array<{ path: string; pattern: string }> = [];
      for (const path of touchedPaths(ctx.change)) {
        const match = firstMatch(globs, path);
        if (match) hits.push({ path, pattern: match.pattern });
      }
      const metrics = { protected_files: hits.length, patterns: globs.length };
      if (hits.length === 0) {
        return { result: "pass", summary: "No protected files touched", metrics };
      }
      const findings: GateFinding[] = hits.slice(0, MAX_FINDINGS).map((hit) => ({
        severity: "high",
        message: `Protected path changed (matches ${hit.pattern})`,
        path: hit.path,
      }));
      return {
        result: "fail",
        summary: `${plural(hits.length, "protected path")} changed`,
        detail: hits.map((hit) => `${hit.path}  (matches ${hit.pattern})`).join("\n"),
        reproduce: reproduceDiff(ctx.change, "--name-only"),
        findings,
        metrics,
        fingerprint: await failureFingerprint(
          ctx.gate.name,
          hits.map((hit) => hit.path),
        ),
      };
    },
  };
}
