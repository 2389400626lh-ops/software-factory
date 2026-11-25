/**
 * The CEL variables a gate's expression sees at run time, and their values.
 *
 * `factory validate` type-checks the same expressions before a run, with the scope built in
 * packages/cli (`checks/cel-scope.ts`): `work` from the WorkItem schema, and `change`, `risk`
 * and `run` from @agentrail/cel's `builtinVariables`. This file builds the run-time side the
 * same way, so an expression that validates also compiles here.
 */
import {
  builtinVariables,
  type CelVariables,
  type CheckedProgram,
  compile,
  evaluate,
  fromJsonSchema,
  type SchemaDocument,
  toVariables,
} from "@agentrail/cel";
import { loadSchemas } from "@agentrail/contracts";
import { diffStat, touchedPaths } from "../change.ts";
import type { Change } from "../contract.ts";

/**
 * `change` in an expression. The first three fields are the ones @agentrail/cel declares
 * (`builtinVariables.change`); the rest are also read off the Change, and `factory validate`
 * accepts them only once that declaration lists them too.
 */
export const changeVariables = {
  ...builtinVariables.change,
  lines_added: "int",
  lines_removed: "int",
  /** "owner/name". */
  repo: "string",
  base_ref: "string",
  head_ref: "string",
  labels: ["string"],
  /** `kind` is "user" or "bot". */
  author: { login: "string", kind: "string" },
  files: [{ path: "string", status: "string", added: "int", removed: "int", binary: "bool" }],
} as const satisfies CelVariables;

/** The value of `change` for one Change. `paths` holds both sides of a rename. */
export function changeBinding(change: Change): Record<string, unknown> {
  const stat = diffStat(change);
  return {
    paths: touchedPaths(change),
    lines_changed: stat.lines,
    files_changed: stat.files,
    lines_added: stat.added,
    lines_removed: stat.removed,
    repo: change.repo.slug,
    base_ref: change.base.ref,
    head_ref: change.head.ref,
    labels: [...change.labels],
    author: { login: change.author.login, kind: change.author.kind },
    files: change.files.map((file) => ({
      path: file.path,
      status: file.status,
      added: file.added,
      removed: file.removed,
      binary: file.binary,
    })),
  };
}

let workScope: { variables: CelVariables; open: string[] } | undefined;

/**
 * `work` as the WorkItem schema describes it. Fields with an open type (`work.params`) can't
 * be declared until the CEL engine has `dyn`; they are listed in `open`.
 */
export function workVariables(): { variables: CelVariables; open: string[] } {
  if (!workScope) {
    const docs: SchemaDocument[] = loadSchemas().map((s) => ({ id: s.id, schema: s.schema }));
    const entry = docs.find((d) => d.id.endsWith("/work-item.schema.json"));
    workScope = entry
      ? toVariables({ work: fromJsonSchema(entry.schema, { base: entry.id, schemas: docs }) })
      : { variables: {}, open: ["work"] };
  }
  return workScope;
}

/** The value of `work` the Change itself carries: its id, title and body. */
export function workBinding(change: Change): Record<string, unknown> | undefined {
  const item = change.workItem;
  if (!item) return undefined;
  return {
    id: item.id,
    title: item.title,
    ...(item.body !== undefined ? { body: item.body } : {}),
  };
}

export type CelCheck =
  | { ok: true; value: boolean }
  | { ok: false; stage: "compile" | "evaluate"; message: string };

const programs = new Map<string, CheckedProgram>();
const MAX_PROGRAMS = 128;

/** Compiles (once per expression and scope) and evaluates a boolean expression. */
export function checkCel(
  expression: string,
  variables: CelVariables,
  bindings: Readonly<Record<string, unknown>>,
): CelCheck {
  const key = `${JSON.stringify(variables)}\n${expression}`;
  let program = programs.get(key);
  if (!program) {
    const compiled = compile(expression, { variables, expect: "bool" });
    if (!compiled.ok) {
      const message = compiled.errors.map((e) => `${e.line}:${e.column}: ${e.message}`).join("\n");
      return { ok: false, stage: "compile", message };
    }
    program = compiled.program;
    if (programs.size >= MAX_PROGRAMS) programs.clear();
    programs.set(key, program);
  }
  const result = evaluate(program, bindings);
  if (!result.ok) return { ok: false, stage: "evaluate", message: result.error.message };
  if (typeof result.value !== "boolean") {
    return { ok: false, stage: "evaluate", message: "the expression did not return a bool" };
  }
  return { ok: true, value: result.value };
}
