/**
 * The effective configuration of a `.factory/` directory, value by value, with where each value
 * was set. `factory plan` diffs two of these; `factory explain` prints one workflow's.
 *
 * "Effective" means after `extends:` and overlays: a workflow that extends a template is the
 * template with the workflow's own changes applied (checks/extends.ts does the merge; this file
 * never merges anything itself). Every other document is effective as written.
 *
 * Where a value was set is worked out from the files, not from a second merge: the value at an
 * effective path was set by the last file in the `extends:` chain that writes that path. Three
 * places need care, because the merge treats them specially:
 *
 * - `spec.stages` is matched by stage `id`, so a path is translated to the file's own index;
 * - a stage's list field can be edited with `{ add, remove }`, so a list item is looked up by
 *   value, in a plain list or in `add`;
 * - a stage's `id` belongs to the file that introduced the stage, not to the ones that patch it.
 *
 * `test/effective.test.ts` checks the result against the files: every value this file attributes
 * to a file is really written there.
 */
import {
  type Effective,
  findBase,
  isListOp,
  parseExtends,
  resolveExtends,
  versionOf,
} from "./checks/extends.ts";
import { Reporter } from "./report.ts";
import { type DocumentKind, KINDS } from "./seams.ts";
import { type DocPath, locate, pathToPointer } from "./source.ts";
import { isRec, type Rec, str } from "./util.ts";
import type { DocEntry, Workspace } from "./workspace.ts";

/**
 * The layers of architecture plan §3.3. Offline, only the repository's own files are visible:
 * pack defaults and team policy live elsewhere. `engine` is a default the code supplies when no
 * file sets a value, and `run` is a run's own parameters.
 */
export type Layer = "repo" | "engine" | "run";

/** How a file takes part in a document's effective value. */
export type Role =
  /** The document's own file. */
  | "own"
  /** A template the workflow extends. */
  | "base"
  /** `factory.yaml`. */
  | "factory"
  /** A file the workflow refers to by name. */
  | "gate"
  | "approval"
  | "runner"
  | "profile"
  | "pool"
  /** A built-in default. */
  | "default"
  /** A run's parameters. */
  | "params";

export interface Origin {
  layer: Layer;
  role: Role;
  /** Display path of the file, such as `.factory/gates/tests.yaml`; null for a default. */
  file: string | null;
  line: number | null;
  column: number | null;
  /** The document that file holds, such as `dev.issue-to-pr@7`; null when it has no name. */
  source: string | null;
}

export type LeafValue = string | number | boolean | null | Record<string, never> | never[];

/** One value of an effective document. */
export interface Leaf {
  /** Path from the document root (`spec`, `stages`, 2, `runner`). */
  path: DocPath;
  /**
   * The same path made stable and readable: a list item that has an `id` is named by it
   * (`spec.stages[implement].runner`), and an item of a list of distinct scalars is `…[]`.
   */
  key: string;
  value: LeafValue;
  /** True for an item of a list of distinct scalars, which is compared as a set. */
  item: boolean;
  origin: Origin;
}

export interface EffectiveDoc {
  kind: DocumentKind;
  /** `metadata.name` (`factory` for factory.yaml when it has none). */
  name: string;
  /** A workflow's `metadata.version`. */
  version: string | null;
  /** Kind and name, such as `WorkflowTemplate dev.issue-to-pr@7`. Unique in a valid directory. */
  id: string;
  file: string;
  entry: DocEntry;
  /** Root-first: the templates a workflow extends, then the workflow. One file otherwise. */
  chain: Array<{ file: string; source: string; role: "own" | "base" }>;
  /** False when a base template isn't available, so the values it would set are missing. */
  complete: boolean;
  /**
   * `{ metadata, spec }` with `extends:` applied. `metadata` has no name or version, and is left
   * out when nothing else is in it.
   */
  value: Rec;
  leaves: Leaf[];
  /** For each list compared by id or by value: its key and the ids or values, in order. */
  orders: Map<string, string[]>;
}

export interface EffectiveConfig {
  ws: Workspace;
  docs: EffectiveDoc[];
  /** Files that hold no usable document: they don't parse, or their kind doesn't fit. */
  skipped: string[];
  effective: Map<DocEntry, Effective>;
}

const isScalar = (v: unknown): v is string | number | boolean | null =>
  v === null || typeof v === "string" || typeof v === "number" || typeof v === "boolean";

export function deepEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (Array.isArray(a) && Array.isArray(b))
    return a.length === b.length && a.every((v, i) => deepEqual(v, b[i]));
  if (isRec(a) && isRec(b)) {
    const ka = Object.keys(a);
    return ka.length === Object.keys(b).length && ka.every((k) => k in b && deepEqual(a[k], b[k]));
  }
  return false;
}

function sourceOf(entry: DocEntry): string {
  const version = entry.dirKind === "WorkflowTemplate" ? versionOf(entry) : undefined;
  const name = entry.name ?? (entry.dirKind === "Factory" ? "factory" : "?");
  return version === undefined ? name : `${name}@${version}`;
}

function originAt(entry: DocEntry, role: Role, path: DocPath): Origin {
  const pos = locate(entry.src, path);
  return {
    layer: "repo",
    role,
    file: entry.file,
    line: pos.line,
    column: pos.column,
    source: sourceOf(entry),
  };
}

/** How a list is compared: by each item's `id`, by its value, or by position. */
type ListMode = "id" | "value" | "index";

export function listMode(list: readonly unknown[]): ListMode {
  if (list.length === 0) return "index";
  if (list.every((v) => isRec(v) && typeof v.id === "string")) {
    const ids = list.map((v) => (v as Rec).id);
    if (new Set(ids).size === ids.length) return "id";
  }
  if (list.every((v) => isScalar(v) && v !== null)) {
    if (new Set(list.map((v) => JSON.stringify(v))).size === list.length) return "value";
  }
  return "index";
}

const KEY_SAFE = /^[A-Za-z_][A-Za-z0-9_-]*$/;
const keySegment = (key: string, name: string) =>
  KEY_SAFE.test(name) ? (key ? `${key}.${name}` : name) : `${key}[${JSON.stringify(name)}]`;

/**
 * Every leaf of `value`, depth first, in document order. `originOf` says where the value at a
 * path came from.
 */
export function flatten(
  value: unknown,
  originOf: (path: DocPath, value: unknown) => Origin,
): { leaves: Leaf[]; orders: Map<string, string[]> } {
  const leaves: Leaf[] = [];
  const orders = new Map<string, string[]>();
  const leaf = (path: DocPath, key: string, v: LeafValue, item: boolean) => {
    leaves.push({ path, key, value: v, item, origin: originOf(path, v) });
  };
  const go = (v: unknown, path: DocPath, key: string) => {
    if (Array.isArray(v)) {
      if (v.length === 0) return leaf(path, key, [], false);
      const mode = listMode(v);
      if (mode === "id")
        orders.set(
          key,
          v.map((x) => String((x as Rec).id)),
        );
      if (mode === "value")
        orders.set(
          key,
          v.map((x) => JSON.stringify(x)),
        );
      v.forEach((x, i) => {
        if (mode === "value") leaf([...path, i], `${key}[]`, x as LeafValue, true);
        else
          go(x, [...path, i], mode === "id" ? `${key}[${String((x as Rec).id)}]` : `${key}[${i}]`);
      });
      return;
    }
    if (isRec(v)) {
      const keys = Object.keys(v);
      if (keys.length === 0) return leaf(path, key, {}, false);
      for (const k of keys) go(v[k], [...path, k], keySegment(key, k));
      return;
    }
    leaf(path, key, isScalar(v) ? v : String(v), false);
  };
  go(value, [], "");
  return { leaves, orders };
}

/**
 * Where a file's own `spec` writes the value at an effective `spec` path, as a path into that
 * file's `spec`; undefined when the file doesn't write it.
 */
function writtenAt(
  rawSpec: unknown,
  effSpec: Rec,
  path: DocPath,
  value: unknown,
): DocPath | undefined {
  let rawPath: DocPath = path;
  const inStage = path[0] === "stages" && typeof path[1] === "number";
  if (inStage) {
    const stage = Array.isArray(effSpec.stages) ? effSpec.stages[path[1] as number] : undefined;
    const id = isRec(stage) ? str(stage.id) : undefined;
    const rawStages = isRec(rawSpec) && Array.isArray(rawSpec.stages) ? rawSpec.stages : [];
    const j = id === undefined ? -1 : rawStages.findIndex((s) => isRec(s) && s.id === id);
    if (j === -1) return undefined;
    rawPath = ["stages", j, ...path.slice(2)];
  }
  let cur: unknown = rawSpec;
  const at: Array<string | number> = [];
  for (let i = 0; i < rawPath.length; i++) {
    const seg = rawPath[i] as string | number;
    const last = i === rawPath.length - 1;
    // A stage's list field: `{ add, remove }` or a plain list. Later layers can remove items, so
    // an item's position in the effective list isn't its position here; look it up by value.
    const stageField = inStage && at.length === 3;
    if (stageField && isListOp(cur)) {
      if (!last || !Array.isArray(cur.add)) return undefined;
      const j = cur.add.findIndex((x) => deepEqual(x, value));
      return j === -1 ? undefined : [...at, "add", j];
    }
    if (Array.isArray(cur)) {
      if (typeof seg !== "number") return undefined;
      if (stageField && last && isScalar(value)) {
        const j = cur.indexOf(value);
        return j === -1 ? undefined : [...at, j];
      }
      cur = cur[seg];
      at.push(seg);
    } else if (isRec(cur)) {
      if (!(String(seg) in cur)) return undefined;
      cur = cur[String(seg)];
      at.push(seg);
    } else return undefined;
    if (cur === undefined) return undefined;
  }
  return at;
}

/** The entries a workflow is built from, root first. Just the workflow when it extends nothing. */
function chainOf(ws: Workspace, entry: DocEntry): DocEntry[] {
  const chain = [entry];
  let cur = entry;
  for (;;) {
    const ext = isRec(cur.data) ? str(cur.data.extends) : undefined;
    const ref = ext === undefined ? undefined : parseExtends(ext);
    const base = ref === undefined ? undefined : findBase(ws, ref);
    if (base === undefined || chain.includes(base)) return chain;
    chain.unshift(base);
    cur = base;
  }
}

const specOf = (entry: DocEntry): unknown => (isRec(entry.data) ? entry.data.spec : undefined);

/** `metadata` without the fields that name the document. */
function describingMetadata(entry: DocEntry): Rec {
  const meta = isRec(entry.data) && isRec(entry.data.metadata) ? entry.data.metadata : {};
  const { name: _name, version: _version, ...rest } = meta;
  return rest;
}

function documentOf(
  ws: Workspace,
  entry: DocEntry,
  kind: DocumentKind,
  effective: Map<DocEntry, Effective>,
): EffectiveDoc {
  const eff = kind === "WorkflowTemplate" ? effective.get(entry) : undefined;
  const complete = eff?.complete ?? true;
  // An incomplete chain was not merged, so only the workflow's own file is in play.
  const chain = eff?.complete ? chainOf(ws, entry) : [entry];
  const spec = eff?.spec ?? (isRec(specOf(entry)) ? (specOf(entry) as Rec) : {});
  // A document whose metadata only names it has nothing there to report.
  const described = describingMetadata(entry);
  const value: Rec = Object.keys(described).length === 0 ? { spec } : { metadata: described, spec };

  const originOf = (path: DocPath, leafValue: unknown): Origin => {
    if (path[0] !== "spec" || chain.length === 1) return originAt(entry, "own", path);
    const specPath = path.slice(1);
    const isStageId = specPath[0] === "stages" && specPath[2] === "id" && specPath.length === 3;
    // A stage's id belongs to the file that introduced the stage; anything else to the last
    // file that writes it.
    const order = isStageId ? chain : [...chain].reverse();
    for (const file of order) {
      const at = writtenAt(specOf(file), spec, specPath, leafValue);
      if (at !== undefined) return originAt(file, file === entry ? "own" : "base", ["spec", ...at]);
    }
    return originAt(entry, "own", ["spec"]);
  };

  const { leaves, orders } = flatten(value, originOf);
  const version = kind === "WorkflowTemplate" ? (versionOf(entry) ?? null) : null;
  const name = entry.name ?? "factory";
  return {
    kind,
    name,
    version,
    id: `${kind} ${version === null ? name : `${name}@${version}`}`,
    file: entry.file,
    entry,
    chain: chain.map((e) => ({
      file: e.file,
      source: sourceOf(e),
      role: e === entry ? "own" : "base",
    })),
    complete,
    value,
    leaves,
    orders,
  };
}

/**
 * The effective documents of a loaded `.factory/`. A file that doesn't parse, isn't a mapping,
 * has no name, or declares a kind that doesn't fit where it sits is skipped and listed: `factory
 * validate` says what is wrong with it.
 */
export function effectiveConfig(ws: Workspace): EffectiveConfig {
  const usable: Array<{ entry: DocEntry; kind: DocumentKind }> = [];
  const skipped = new Set<string>();
  for (const entry of ws.entries) {
    const kind = KINDS.find((k) => k === entry.dirKind);
    if (kind === undefined) continue; // a runtime record, not configuration
    const named = entry.name !== undefined || kind === "Factory";
    if (!entry.parsed || !isRec(entry.data) || entry.kind !== kind || !named)
      skipped.add(entry.file);
    else usable.push({ entry, kind });
  }
  const scoped: Workspace = { ...ws, entries: usable.map((u) => u.entry) };
  // The overlay problems are validate's to report; here only the merged result matters.
  const quiet = new Map(scoped.entries.map((e) => [e, new Reporter([])] as const));
  const effective = resolveExtends(scoped, quiet);

  const docs: EffectiveDoc[] = [];
  const seen = new Set<string>();
  for (const { entry, kind } of usable) {
    const doc = documentOf(scoped, entry, kind, effective);
    if (seen.has(doc.id)) {
      skipped.add(entry.file);
      continue;
    }
    seen.add(doc.id);
    docs.push(doc);
  }
  docs.sort((a, b) =>
    a.kind === b.kind
      ? a.id < b.id
        ? -1
        : a.id > b.id
          ? 1
          : 0
      : KINDS.indexOf(a.kind) - KINDS.indexOf(b.kind),
  );
  return { ws: scoped, docs, skipped: [...skipped].sort(), effective };
}

/** A leaf's JSON pointer into its effective document. */
export const pointerOf = (leaf: Leaf): string => pathToPointer(leaf.path);

/** The key that identifies a leaf across two versions of a document. */
export const identityOf = (leaf: Leaf): string =>
  leaf.item ? `${leaf.key}=${JSON.stringify(leaf.value)}` : leaf.key;

/**
 * Which workflows use a reusable document, as `name@version (stage id)` strings. A gate or an
 * approval policy that a workflow defines inline under the same name hides the file, so that
 * workflow isn't a user.
 */
export function usersOf(config: EffectiveConfig, doc: EffectiveDoc): string[] {
  const users = new Set<string>();
  const factory = config.docs.find((d) => d.kind === "Factory");
  const factoryDefaults =
    factory && isRec(factory.value.spec) && isRec(factory.value.spec.defaults)
      ? factory.value.spec.defaults
      : {};
  for (const wf of config.docs) {
    if (wf.kind !== "WorkflowTemplate") continue;
    const spec = isRec(wf.value.spec) ? wf.value.spec : {};
    const label = wf.version === null ? wf.name : `${wf.name}@${wf.version}`;
    const defaults = isRec(spec.defaults) ? spec.defaults : {};
    const inline = (section: unknown) => isRec(section) && doc.name in section;
    const stages = Array.isArray(spec.stages) ? spec.stages.filter(isRec) : [];
    for (const stage of stages) {
      const where = `${label} (stage ${String(stage.id ?? "?")})`;
      const gates = Array.isArray(stage.gates) ? stage.gates : [];
      if (doc.kind === "Gate" && gates.includes(doc.name) && !inline(spec.gates)) users.add(where);
      if (
        doc.kind === "ApprovalPolicy" &&
        (stage.approval === doc.name || stage.policy === doc.name) &&
        !inline(spec.approvals)
      )
        users.add(where);
      if (doc.kind === "TaskProfile" && (stage.profile ?? defaults.profile) === doc.name)
        users.add(where);
      if (doc.kind === "Runner") {
        const stageRunner = stage.runner ?? defaults.runner ?? factoryDefaults.runner;
        const gateRunners = gates.map((g) => {
          const gate = isRec(spec.gates) ? spec.gates[String(g)] : undefined;
          if (isRec(gate)) return gate.runner;
          const file = config.docs.find((d) => d.kind === "Gate" && d.name === g);
          return file && isRec(file.value.spec) ? file.value.spec.runner : undefined;
        });
        if (stageRunner === doc.name || gateRunners.includes(doc.name)) users.add(where);
      }
    }
  }
  return [...users].sort();
}
