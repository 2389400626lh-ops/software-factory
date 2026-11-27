/**
 * The profile catalog and its classifier (architecture plan §5.7): TaskProfiles from
 * `.factory/profiles/`, changed only by pull request, and a CEL `match` over `work` that picks
 * one for a work item when the stage names none.
 *
 * - The catalog keeps the order it was given (`readProfileDirectory` sorts by file name), and
 *   the first profile whose `match` is true wins. Every match is reported, so a caller can show
 *   when more than one fits.
 * - The caller passes the profiles a work item may get (`eligible`): the authoritative set, for
 *   a named profile and a match alike. A profile outside it is never selected.
 * - A `match` that fails to evaluate (an error, the cost limit, not a bool) and comes before
 *   every true match fails classification: it might have won, and file-name order says nothing
 *   about which profile is narrower, so falling through to a later one could widen the run.
 *   A failed match after the winner can't change the result; it is reported.
 * - `work` is CEL input only: it is bound as data, never compiled.
 * - Matches are type-checked against the WorkItem schema when the catalog loads, as
 *   `factory validate` checks them, so a typo is a load error, not a silent miss.
 */
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import {
  type CelShape,
  type CheckedProgram,
  compile,
  evaluate,
  fromJsonSchema,
  type SchemaDocument,
  toVariables,
} from "@agentrail/cel";
import { loadSchemas, type TaskProfile, validate, type WorkItem } from "@agentrail/contracts";
import { parse as parseYaml } from "yaml";
import { err, ok, type ProfileInput, type Result } from "./types.ts";

export type CatalogProfile = ProfileInput & {
  /** Where it was read from, for messages. */
  file?: string;
  profile: TaskProfile;
};

export type ProfileIssue = { file?: string; message: string };

export type ProfileCatalog = {
  readonly profiles: readonly CatalogProfile[];
  get(name: string): CatalogProfile | undefined;
  /**
   * Picks the profile for a work item from the `eligible` profiles: the one named (a stage's or
   * agent's `profile`), else the first whose `match` is true. `profile` is undefined when none
   * matches. Errors: `resource_not_found` (the named profile isn't defined), `policy_denied`
   * (the named profile isn't eligible), `resource_invalid` (a match that might have won couldn't
   * be evaluated).
   */
  classify(work: WorkItem, options: ClassifyOptions): Result<Classification>;
};

export type ClassifyOptions = {
  /** A stage's or agent's `profile`. */
  named?: string;
  /**
   * The profiles this work item may get, by name: the caller's policy, authoritative for both a
   * named profile and a match. Names the catalog doesn't define are ignored.
   */
  eligible: Iterable<string>;
};

export type Classification = {
  profile?: CatalogProfile;
  by?: "named" | "match";
  /** Every eligible profile whose `match` was true, in catalog order. */
  matched: string[];
  /** Matches after the first true one that couldn't be evaluated for this work item. */
  failed: { profile: string; message: string }[];
};

let workVariables: ReturnType<typeof toVariables>["variables"] | undefined;
function variables() {
  if (workVariables === undefined) {
    const docs: SchemaDocument[] = loadSchemas().map((s) => ({ id: s.id, schema: s.schema }));
    const entry = docs.find((d) => d.id.endsWith("/work-item.schema.json"));
    const work: CelShape = entry
      ? fromJsonSchema(entry.schema, { base: entry.id, schemas: docs })
      : "dyn";
    workVariables = toVariables({ work }).variables;
  }
  return workVariables;
}

/**
 * Builds the catalog from parsed documents. Every document must be a valid TaskProfile with a
 * unique name and a `match` that type-checks; otherwise the issues are returned and no catalog.
 */
export function loadProfiles(
  docs: readonly { file?: string; data: unknown }[],
): { ok: true; value: ProfileCatalog } | { ok: false; issues: ProfileIssue[] } {
  const issues: ProfileIssue[] = [];
  const profiles: CatalogProfile[] = [];
  const programs = new Map<string, CheckedProgram>();
  for (const { file, data } of docs) {
    const at = file === undefined ? {} : { file };
    const checked = validate("TaskProfile", data);
    if (!checked.ok) {
      const first = checked.errors[0];
      issues.push({
        ...at,
        message: `not a valid TaskProfile: ${first ? `${first.pointer || "/"} ${first.message}` : "invalid"}`,
      });
      continue;
    }
    const profile = checked.value;
    const name = profile.metadata.name;
    if (profiles.some((p) => p.name === name)) {
      issues.push({ ...at, message: `two task profiles are named ${name}` });
      continue;
    }
    if (profile.spec.match !== undefined) {
      const compiled = compile(profile.spec.match, { variables: variables(), expect: "bool" });
      if (!compiled.ok) {
        issues.push({
          ...at,
          message: `profile ${name}: match: ${compiled.errors.map((e) => `${e.line}:${e.column}: ${e.message}`).join("; ")}`,
        });
        continue;
      }
      programs.set(name, compiled.program);
    }
    profiles.push({ name, spec: profile.spec, profile, ...at });
  }
  if (issues.length > 0) return { ok: false, issues };
  const byName = new Map(profiles.map((p) => [p.name, p]));
  return {
    ok: true,
    value: {
      profiles,
      get: (name) => byName.get(name),
      classify(work, { named, eligible }) {
        const allowed = new Set(eligible);
        if (named !== undefined) {
          const found = byName.get(named);
          if (!found)
            return err(
              "resource_not_found",
              `task profile ${named} is not defined in .factory/profiles/`,
            );
          if (!allowed.has(named)) {
            return err("policy_denied", `task profile ${named} isn't eligible for this work item`);
          }
          return ok({ profile: found, by: "named", matched: [], failed: [] });
        }
        const matched: string[] = [];
        const failed: Classification["failed"] = [];
        for (const p of profiles) {
          const program = programs.get(p.name);
          if (!program || !allowed.has(p.name)) continue;
          const result = evaluate(program, { work });
          const problem = !result.ok
            ? `${result.error.code}: ${result.error.message}`
            : typeof result.value !== "boolean"
              ? `match gave a ${typeof result.value}, not a bool`
              : undefined;
          if (problem === undefined) {
            if (result.ok && result.value === true) matched.push(p.name);
            continue;
          }
          // Before any match, this one might have won: never fall through to a later profile.
          if (matched.length === 0) {
            return err(
              "resource_invalid",
              `task profile ${p.name}'s match can't be evaluated for this work item (${problem}); no profile after it is picked in its place`,
            );
          }
          failed.push({ profile: p.name, message: problem });
        }
        const first = matched[0];
        return ok(
          first === undefined
            ? { matched, failed }
            : { profile: byName.get(first) as CatalogProfile, by: "match", matched, failed },
        );
      },
    },
  };
}

/** Reads `*.yaml` and `*.yml` from a profiles directory, sorted by file name, then loads them. */
export async function readProfileDirectory(
  dir: string,
): Promise<{ ok: true; value: ProfileCatalog } | { ok: false; issues: ProfileIssue[] }> {
  let names: string[];
  try {
    names = (await readdir(dir)).filter((n) => /\.ya?ml$/.test(n)).sort();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return loadProfiles([]);
    throw error;
  }
  const docs: { file: string; data: unknown }[] = [];
  const issues: ProfileIssue[] = [];
  for (const name of names) {
    const file = join(dir, name);
    try {
      docs.push({ file, data: parseYaml(await readFile(file, "utf8")) });
    } catch (error) {
      issues.push({ file, message: `not YAML: ${(error as Error).message}` });
    }
  }
  if (issues.length > 0) return { ok: false, issues };
  return loadProfiles(docs);
}
