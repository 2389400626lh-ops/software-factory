/**
 * The difference between two effective configurations (effective.ts), grouped by document and,
 * inside a document, by the layer the change comes from: the document's own file, or a template
 * it extends. A change to a base template shows up in every workflow that extends it, which is
 * the point: the reader sees what will run differently, not which lines moved.
 */
import {
  type EffectiveConfig,
  type EffectiveDoc,
  identityOf,
  type Layer,
  type Leaf,
  type LeafValue,
  pointerOf,
  usersOf,
} from "./effective.ts";
import { type DocumentKind, KINDS } from "./seams.ts";

export interface Change {
  /** `add` and `remove` carry one value; `change` both; `reorder` the two orders of a list. */
  op: "add" | "remove" | "change" | "reorder";
  /** The readable path, such as `spec.stages[implement].gates[]`. */
  path: string;
  /** JSON pointer into the effective document (the new one, or the old one for a removal). */
  pointer: string | null;
  before: LeafValue | string[] | null;
  after: LeafValue | string[] | null;
  /** Where the new value is written (for a removal or a reorder: null). */
  line: number | null;
  column: number | null;
}

export interface LayerChanges {
  layer: Layer;
  /** `own`: the document's file. `base`: a template the workflow extends. */
  role: "own" | "base";
  file: string;
  /** The document in that file, such as `dev.issue-to-pr@7`. */
  source: string | null;
  changes: Change[];
}

export interface DocumentPlan {
  kind: DocumentKind;
  name: string;
  version: string | null;
  /** Kind and name, such as `WorkflowTemplate dev.issue-to-pr@7`. */
  id: string;
  file: string;
  status: "added" | "removed" | "changed";
  /** False when a base template isn't available, so the plan misses what it would set. */
  complete: boolean;
  layers: LayerChanges[];
  /** For a reusable document (gate, approval policy, profile, runner): where it is used. */
  usedBy: string[];
}

export interface PlanSummary {
  documents: { added: number; removed: number; changed: number; unchanged: number };
  values: { added: number; removed: number; changed: number; reordered: number };
}

export interface PlanDiff {
  documents: DocumentPlan[];
  summary: PlanSummary;
}

function sameValue(a: LeafValue, b: LeafValue): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

function layerOf(
  layers: Map<string, LayerChanges>,
  role: "own" | "base",
  file: string,
  source: string | null,
): LayerChanges {
  const key = `${role}\u0000${file}`;
  let layer = layers.get(key);
  if (!layer) {
    layer = { layer: "repo", role, file, source, changes: [] };
    layers.set(key, layer);
  }
  return layer;
}

function sameOrder(order: string[] | undefined, target: string[]): boolean {
  return order?.length === target.length && order.every((v, i) => v === target[i]);
}

function diffDocument(
  before: EffectiveDoc | undefined,
  after: EffectiveDoc | undefined,
  beforeConfig: EffectiveConfig | undefined,
  afterConfig: EffectiveConfig | undefined,
): LayerChanges[] {
  const doc = (after ?? before) as EffectiveDoc;
  const layers = new Map<string, LayerChanges>();
  const own = () =>
    layerOf(layers, "own", doc.file, doc.chain[doc.chain.length - 1]?.source ?? null);
  const forLeaf = (leaf: Leaf) =>
    leaf.origin.role === "base" && leaf.origin.file !== null
      ? layerOf(layers, "base", leaf.origin.file, leaf.origin.source)
      : own();

  // Walk back while the same change is already present in the immediate base.
  // This also attributes edits made by an intermediate overlay in a longer chain.
  const inheritedChange = (changed: (oldBase: EffectiveDoc, newBase: EffectiveDoc) => boolean) => {
    let layer = own();
    let i = 2;
    while (before && after) {
      const base = after.chain.at(-i);
      if (!base || base.source !== before.chain.at(-i)?.source) break;
      const id = `WorkflowTemplate ${base.source}`;
      const oldBase = beforeConfig?.docs.find((d) => d.id === id);
      const newBase = afterConfig?.docs.find((d) => d.id === id);
      if (!oldBase || !newBase || !changed(oldBase, newBase)) break;
      layer = layerOf(layers, "base", base.file, base.source);
      i++;
    }
    return layer;
  };

  const old = new Map((before?.leaves ?? []).map((l) => [identityOf(l), l] as const));
  const seen = new Set<string>();
  for (const leaf of after?.leaves ?? []) {
    const id = identityOf(leaf);
    seen.add(id);
    const was = old.get(id);
    if (was !== undefined && sameValue(was.value, leaf.value)) continue;
    forLeaf(leaf).changes.push({
      op: was === undefined ? "add" : "change",
      path: leaf.key,
      pointer: pointerOf(leaf),
      before: was === undefined ? null : was.value,
      after: leaf.value,
      line: leaf.origin.line,
      column: leaf.origin.column,
    });
  }
  for (const [id, leaf] of old) {
    if (seen.has(id)) continue;
    const contains = (d: EffectiveDoc) => d.leaves.some((l) => identityOf(l) === id);
    const layer = inheritedChange((a, b) => contains(a) && !contains(b));
    layer.changes.push({
      op: "remove",
      path: leaf.key,
      pointer: pointerOf(leaf),
      before: leaf.value,
      after: null,
      line: null,
      column: null,
    });
  }
  // A list compared by id or by value that holds the same items in another order.
  if (before !== undefined && after !== undefined) {
    for (const [key, order] of after.orders) {
      const was = before.orders.get(key);
      if (!was) continue;
      const oldSet = new Set(was);
      const newSet = new Set(order);
      const kept = was.filter((v) => newSet.has(v));
      const now = order.filter((v) => oldSet.has(v));
      if (kept.every((v, i) => v === now[i])) continue;
      const common = new Set(kept);
      const matches = (d: EffectiveDoc, target: string[]) =>
        sameOrder(
          d.orders.get(key)?.filter((v) => common.has(v)),
          target,
        );
      inheritedChange((a, b) => matches(a, kept) && matches(b, now)).changes.push({
        op: "reorder",
        path: key,
        pointer: null,
        before: was,
        after: order,
        line: null,
        column: null,
      });
    }
  }
  // Base templates root first, then the document's own file.
  const chain = doc.chain.map((c) => c.file);
  return [...layers.values()]
    .filter((l) => l.changes.length > 0)
    .sort((a, b) => {
      if (a.role !== b.role) return a.role === "base" ? -1 : 1;
      return chain.indexOf(a.file) - chain.indexOf(b.file);
    });
}

const REUSABLE: ReadonlySet<DocumentKind> = new Set([
  "Gate",
  "ApprovalPolicy",
  "TaskProfile",
  "Runner",
]);

/** What changes between two effective configurations. Either may be undefined: no `.factory/`. */
export function diffConfigs(
  before: EffectiveConfig | undefined,
  after: EffectiveConfig | undefined,
): PlanDiff {
  const old = new Map((before?.docs ?? []).map((d) => [d.id, d] as const));
  const now = new Map((after?.docs ?? []).map((d) => [d.id, d] as const));
  const ids = [...new Set([...now.keys(), ...old.keys()])];
  const documents: DocumentPlan[] = [];
  const summary: PlanSummary = {
    documents: { added: 0, removed: 0, changed: 0, unchanged: 0 },
    values: { added: 0, removed: 0, changed: 0, reordered: 0 },
  };
  for (const id of ids) {
    const a = old.get(id);
    const b = now.get(id);
    const layers = diffDocument(a, b, before, after);
    if (layers.length === 0 && a !== undefined && b !== undefined) {
      summary.documents.unchanged++;
      continue;
    }
    const doc = (b ?? a) as EffectiveDoc;
    const status = a === undefined ? "added" : b === undefined ? "removed" : "changed";
    summary.documents[status]++;
    for (const layer of layers)
      for (const c of layer.changes) {
        if (c.op === "add") summary.values.added++;
        else if (c.op === "remove") summary.values.removed++;
        else if (c.op === "change") summary.values.changed++;
        else summary.values.reordered++;
      }
    const config = b === undefined ? before : after;
    documents.push({
      kind: doc.kind,
      name: doc.name,
      version: doc.version,
      id,
      file: doc.file,
      status,
      complete: doc.complete,
      layers,
      usedBy: config && REUSABLE.has(doc.kind) ? usersOf(config, doc) : [],
    });
  }
  // The order effectiveConfig gives: by kind, then by name.
  documents.sort((x, y) =>
    x.kind === y.kind
      ? x.id < y.id
        ? -1
        : x.id > y.id
          ? 1
          : 0
      : KINDS.indexOf(x.kind) - KINDS.indexOf(y.kind),
  );
  return { documents, summary };
}
