import { existsSync, statSync } from "node:fs";
import { relative, resolve, sep } from "node:path";
import { loadAgent } from "@agentrail/agent-stage";
import { type CompileError, compileFactory, type FactoryDocument } from "@agentrail/workflow";
import { agentFiles, agentsApply, checkAgentFiles, checkAgentReferences } from "./checks/agents.ts";
import { checkCel } from "./checks/cel.ts";
import { builtinEntries, extendsBuiltin, resolveExtends } from "./checks/extends.ts";
import { checkNames } from "./checks/names.ts";
import { checkReferences } from "./checks/references.ts";
import { checkSchema } from "./checks/schema.ts";
import { checkStageIds } from "./checks/stages.ts";
import { hintFor } from "./hints.ts";
import { finalizeProblems, type Problem } from "./problems.ts";
import { Reporter } from "./report.ts";
import { KINDS, type Kind, type Seams } from "./seams.ts";
import { isRec } from "./util.ts";
import {
  at,
  type DocEntry,
  entriesOf,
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
  const agents = agentsApply(ws);
  for (const e of scoped.entries) {
    const kind = kinds.get(e);
    if (kind === undefined) continue;
    const r = reporters.get(e) as Reporter;
    if (kind === "WorkflowTemplate") checkStageIds(e, r);
    checkReferences(scoped, e, kind, effective.get(e), r);
    checkCel(e, kind, seams.cel, world, r);
    if (agents && kind === "WorkflowTemplate") checkAgentReferences(scoped, e, effective.get(e), r);
  }

  // 4. Agent files (.factory/agents/*.md), with the loader a run uses.
  if (agents) checkAgentFiles(ws, problems);

  return report(ws, problems, seams, agents ? [...agentFiles(ws).values()] : []);
}

function report(
  ws: Workspace,
  problems: Problem[],
  seams: Seams,
  extraFiles: string[],
): ValidationReport {
  const final = finalizeProblems(problems).map(withHint);
  const errors = final.filter((p) => p.severity === "error").length;
  const warnings = final.length - errors;
  const files = [...new Set([...ws.entries.map((e) => e.file), ...extraFiles])].sort();
  return {
    ok: errors === 0,
    root: ws.rootDisplay,
    files,
    problems: final,
    summary: { errors, warnings, files: files.length },
    seams: describeSeams(seams),
  };
}

/** Whether compiling needs the built-in templates: a workflow extends one, or intake names one. */
function needsBuiltins(ws: Workspace): boolean {
  const own = new Set(entriesOf(ws, "WorkflowTemplate").flatMap((e) => (e.name ? [e.name] : [])));
  if (entriesOf(ws, "WorkflowTemplate").some((e) => extendsBuiltin(ws, e))) return true;
  const factory = entriesOf(ws, "Factory")[0]?.data;
  const intake = isRec(factory) && isRec(factory.spec) ? factory.spec.intake : undefined;
  const sources = isRec(intake) && Array.isArray(intake.sources) ? intake.sources : [];
  const builtinNames = new Set(builtinEntries().flatMap((b) => (b.name ? [b.name] : [])));
  return sources.some((s) => {
    const name = isRec(s) && typeof s.workflow === "string" ? s.workflow.split("@")[0] : "";
    return name !== undefined && builtinNames.has(name) && !own.has(name);
  });
}

/** The configuration documents of a workspace, for `compileFactory`, named by display path. */
export function factoryDocuments(ws: Workspace): FactoryDocument[] {
  return ws.entries
    .filter((e) => e.parsed && e.kind !== undefined && e.kind === e.dirKind && isRec(e.data))
    .filter((e) => KINDS.some((k) => k === e.kind))
    .map((e) => ({ file: e.file, data: e.data }));
}

/** Compiles a workspace's workflows the way the engine does, reading agents from its agents/. */
export function compileWorkspace(ws: Workspace, options: { builtins?: boolean } = {}) {
  return compileFactory(factoryDocuments(ws), {
    loadAgent: (name) => loadAgent(ws.root, name),
    builtins: options.builtins ?? needsBuiltins(ws),
  });
}

const COMPILE_HINT =
  "Fix what the message names. This is what the workflow engine reports when it loads the workflow, as `factory up` does.";

function decodePointer(pointer: string): Array<string | number> {
  if (pointer === "") return [];
  return pointer
    .slice(1)
    .split("/")
    .map((s) => s.replaceAll("~1", "/").replaceAll("~0", "~"))
    .map((s) => (/^\d+$/.test(s) ? Number(s) : s));
}

/** A compile error as a problem, with the line and column when the file is the workspace's. */
export function compileProblem(ws: Workspace, error: CompileError): Problem {
  const entry = ws.entries.find((e) => e.file === error.file);
  const pos = entry ? at(entry, decodePointer(error.path)) : undefined;
  return {
    severity: "error",
    code: `compile-${error.code}`,
    message: error.message,
    file: error.file,
    line: pos?.line ?? null,
    column: pos?.column ?? null,
    ...(error.path === "" ? {} : { pointer: error.path }),
    hint: COMPILE_HINT,
  };
}

/**
 * `validateFactory`, then, for a factory that runs agent work and has no errors, compiles its
 * workflows with `compileFactory` from @agentrail/workflow, so what the engine would refuse
 * (an `extends:` chain, a reference, a CEL expression, an agent) is reported here too.
 */
export async function validateAndCompile(options: ValidateOptions): Promise<ValidationReport> {
  const checked = validateFactory(options);
  if (!checked.ok) return checked;
  if (options.dir !== undefined && isFile(resolve(options.cwd, options.dir))) return checked;
  const found = findFactoryDir(options.dir, options.cwd);
  if (!found.ok) return checked;
  const ws = loadWorkspace(found.root);
  if (!agentsApply(ws)) return checked;
  const compiled = await compileWorkspace(ws);
  if (compiled.ok) return checked;
  const problems = [...checked.problems, ...compiled.error.map((e) => compileProblem(ws, e))];
  return report(ws, problems, options.seams, checked.files);
}
