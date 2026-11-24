import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import type { Problem } from "./problems.ts";
import type { Kind } from "./seams.ts";
import { KINDS } from "./seams.ts";
import { locate, parseSource, type SourceFile } from "./source.ts";
import { isRec, type Rec, str } from "./util.ts";

/** One loaded YAML file. */
export interface DocEntry {
  /** Display path, such as `.factory/gates/tests.yaml`. */
  file: string;
  abs: string;
  src: SourceFile;
  /** The kind implied by where the file lives. */
  dirKind: Kind | undefined;
  /** The kind the file declares, when it is a known one. */
  kind: Kind | undefined;
  /** The parsed document. Only meaningful when it is a mapping. */
  data: unknown;
  /** `metadata.name`, when present. */
  name: string | undefined;
  /** True when the YAML parsed without errors. */
  parsed: boolean;
}

export interface Workspace {
  /** Absolute path of the `.factory` directory. */
  root: string;
  /** Display name of the root, relative to its parent: `.factory`. */
  rootDisplay: string;
  entries: DocEntry[];
  /** Everything that isn't a YAML document we load, for example `rubrics/code.md`. */
  otherFiles: Set<string>;
  problems: Problem[];
}

const DIR_KINDS: Record<string, Kind> = {
  workflows: "WorkflowTemplate",
  gates: "Gate",
  approvals: "ApprovalPolicy",
  profiles: "TaskProfile",
  runners: "Runner",
};

export const FACTORY_FILE = "factory.yaml";

export type FindResult = { ok: true; root: string } | { ok: false; error: string };

/**
 * Finds the `.factory` directory. With an explicit path: the path itself if it is a `.factory`
 * directory or holds `factory.yaml`, otherwise its `.factory` child. Without one: the nearest
 * `.factory` at or above the current directory.
 */
export function findFactoryDir(arg: string | undefined, cwd: string): FindResult {
  if (arg !== undefined) {
    const p = resolve(cwd, arg);
    if (!existsSync(p)) return { ok: false, error: `no such directory: ${arg}` };
    if (!statSync(p).isDirectory()) return { ok: false, error: `not a directory: ${arg}` };
    if (basename(p) === ".factory" || existsSync(join(p, FACTORY_FILE)))
      return { ok: true, root: p };
    const child = join(p, ".factory");
    if (existsSync(child) && statSync(child).isDirectory()) return { ok: true, root: child };
    return { ok: false, error: `no .factory directory found in ${arg}` };
  }
  let dir = resolve(cwd);
  for (;;) {
    const candidate = join(dir, ".factory");
    if (existsSync(candidate) && statSync(candidate).isDirectory())
      return { ok: true, root: candidate };
    const parent = dirname(dir);
    if (parent === dir)
      return { ok: false, error: "no .factory directory found here or in any parent directory" };
    dir = parent;
  }
}

function listFiles(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir).sort()) {
    const abs = join(dir, name);
    if (statSync(abs).isDirectory()) out.push(...listFiles(abs));
    else out.push(abs);
  }
  return out;
}

function toPosix(p: string): string {
  return sep === "/" ? p : p.split(sep).join("/");
}

export function loadWorkspace(root: string): Workspace {
  const rootDisplay = basename(root);
  const entries: DocEntry[] = [];
  const otherFiles = new Set<string>();
  const problems: Problem[] = [];

  for (const abs of listFiles(root)) {
    const rel = toPosix(relative(root, abs));
    const display = `${rootDisplay}/${rel}`;
    const isYaml = /\.ya?ml$/i.test(rel);
    if (!isYaml) {
      otherFiles.add(rel);
      continue;
    }
    const first = rel.split("/")[0] as string;
    const isFactoryFile = rel === FACTORY_FILE;
    const dirKind: Kind | undefined = isFactoryFile ? "Factory" : DIR_KINDS[first];
    if (dirKind === undefined) {
      problems.push({
        severity: "warning",
        code: "unrecognized-file",
        message: `YAML file is not in a directory \`factory validate\` reads (${Object.keys(DIR_KINDS).join(", ")}), so it was skipped`,
        file: display,
        line: null,
        column: null,
      });
      continue;
    }
    const text = readFileSync(abs, "utf8");
    const { src, problems: parseProblems } = parseSource(display, text);
    for (const p of parseProblems) {
      problems.push({
        severity: p.severity,
        code: p.code,
        message: p.message,
        file: display,
        line: p.pos.line,
        column: p.pos.column,
      });
    }
    const parsed = src.doc.errors.length === 0;
    const data = parsed ? src.doc.toJS() : undefined;
    const declared = isRec(data) ? str(data.kind) : undefined;
    const kind = KINDS.find((k) => k === declared);
    const meta = isRec(data) && isRec(data.metadata) ? data.metadata : undefined;
    entries.push({
      file: display,
      abs,
      src,
      dirKind,
      kind,
      data,
      name: meta ? str(meta.name) : undefined,
      parsed,
    });
  }
  return { root, rootDisplay, entries, otherFiles, problems };
}

/** Entries of one kind, by the directory they live in. */
export function entriesOf(ws: Workspace, kind: Kind): DocEntry[] {
  return ws.entries.filter((e) => e.parsed && e.dirKind === kind && isRec(e.data));
}

export function at(entry: DocEntry, path: ReadonlyArray<string | number>, at?: "key" | "value") {
  return locate(entry.src, path, at);
}

export type { Rec };
