import { existsSync, statSync } from "node:fs";
import { relative, resolve, sep } from "node:path";
import { checkCel } from "./checks/cel.ts";
import { resolveExtends } from "./checks/extends.ts";
import { checkNames } from "./checks/names.ts";
import { checkReferences } from "./checks/references.ts";
import { checkSchema } from "./checks/schema.ts";
import { checkStageIds } from "./checks/stages.ts";
import { hintFor } from "./hints.ts";
import { finalizeProblems, type Problem } from "./problems.ts";
import { Reporter } from "./report.ts";
import type { Kind, Seams } from "./seams.ts";
import { isRec } from "./util.ts";
import {
  type DocEntry,
  FACTORY_FILE,
  findFactoryDir,
  loadSingleFile,
  loadWorkspace,
  type Workspace,
} from "./workspace.ts";

export interface ValidationReport {
  ok: boolean;
  /** The `.factory` directory that was checked, or the path given when none was found. */
  root: string;
  files: string[];
  problems: Problem[];
  summary: { errors: number; warnings: number; files: number };
  seams: { schemas: { name: string; stub: boolean }; cel: { name: string; stub: boolean } };
}

export interface ValidateOptions {
  /** The path argument as given (a directory or one file), or undefined to search upward. */
  dir: string | undefined;
  /** For a single file: the schema to check it against. */
  kind?: Kind | undefined;
  cwd: string;
  seams: Seams;
}

function describeSeams(seams: Seams): ValidationReport["seams"] {
  return {
    schemas: { name: seams.schemas.name, stub: seams.schemas.stub },
    cel: { name: seams.cel.name, stub: seams.cel.stub },
  };
}

function isFile(path: string): boolean {
  return existsSync(path) && statSync(path).isFile();
}

export function validateFactory(options: ValidateOptions): ValidationReport {
  const { seams } = options;
  if (options.dir !== undefined && isFile(resolve(options.cwd, options.dir))) {
    const abs = resolve(options.cwd, options.dir);
    const display = relative(options.cwd, abs).split(sep).join("/") || options.dir;
    return check(loadSingleFile(abs, display, options.kind), seams);
  }
  const found = findFactoryDir(options.dir, options.cwd);
  if (!found.ok) {
    const problem: Problem = {
      severity: "error",
      code: "no-factory-dir",
      message: found.error,
      file: options.dir ?? ".",
      line: null,
      column: null,
    };
    return {
      ok: false,
      root: options.dir ?? ".",
      files: [],
      problems: [withHint(problem)],
      summary: { errors: 1, warnings: 0, files: 0 },
      seams: describeSeams(seams),
    };
  }

  return check(loadWorkspace(found.root), seams);
}

function withHint(p: Problem): Problem {
  const hint = hintFor(p);
  return hint === undefined ? p : { ...p, hint };
}

function check(ws: Workspace, seams: Seams): ValidationReport {
  const problems: Problem[] = [...ws.problems];
  const reporters = new Map<DocEntry, Reporter>();
  for (const e of ws.entries) reporters.set(e, new Reporter(problems));

  if (!ws.single && !ws.entries.some((e) => e.dirKind === "Factory")) {
    problems.push({
      severity: "error",
      code: "missing-factory-yaml",
      message: `${ws.rootDisplay}/${FACTORY_FILE} not found`,
      file: `${ws.rootDisplay}/${FACTORY_FILE}`,
      line: null,
      column: null,
    });
  }

  // 1. Each file against its schema.
  const kinds = new Map<DocEntry, ReturnType<typeof checkSchema>>();
  for (const e of ws.entries) {
    kinds.set(e, checkSchema(e, seams.schemas, reporters.get(e) as Reporter));
  }

  // Only well-formed documents go on to the semantic checks.
  const usable = (e: DocEntry) => kinds.get(e) !== undefined && isRec(e.data);
  const usableEntries = new Set(ws.entries.filter(usable));
  const scoped: typeof ws = { ...ws, entries: ws.entries.filter((e) => usableEntries.has(e)) };

  // 2. Names, `extends:` chains and overlays.
  checkNames(scoped, reporters);
  const effective = resolveExtends(scoped, reporters);

  // 3. Per-document checks.
  const world = { ws: scoped, effective };
  for (const e of scoped.entries) {
    const kind = kinds.get(e);
    if (kind === undefined) continue;
    const r = reporters.get(e) as Reporter;
    if (kind === "WorkflowTemplate") checkStageIds(e, r);
    checkReferences(scoped, e, kind, effective.get(e), r);
    checkCel(e, kind, seams.cel, world, r);
  }

  const final = finalizeProblems(problems).map(withHint);
  const errors = final.filter((p) => p.severity === "error").length;
  const warnings = final.length - errors;
  return {
    ok: errors === 0,
    root: ws.rootDisplay,
    files: [...new Set(ws.entries.map((e) => e.file))].sort(),
    problems: final,
    summary: { errors, warnings, files: new Set(ws.entries.map((e) => e.file)).size },
    seams: describeSeams(seams),
  };
}
