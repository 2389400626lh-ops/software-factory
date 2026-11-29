/**
 * The `extends:` merge: a workflow overlay applied to the template it extends (architecture plan
 * §3.3). Moved here from packages/cli (P1-17) so the CLI and the engine share one merge; the CLI
 * imports it back with no change in behaviour.
 *
 * Maps (gates, approvals, artifacts and the rest of `spec`) merge by key, deeply. `spec.stages`
 * merge by stage `id`: a new id is appended, a known id is patched field by field. A list field
 * of a stage or approval policy can be edited with `{ add, remove }` (a `ListPatch`). The merge reports problems
 * through a callback, so each caller decides how to show them (the CLI with line and column).
 */

import { ALL_EXCLUSIONS } from "./floors.ts";

export type Rec = Record<string, unknown>;
export type OverlayPath = Array<string | number>;

export function isRec(v: unknown): v is Rec {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function str(v: unknown): string | undefined {
  return typeof v === "string" ? v : undefined;
}

/** One problem the merge found, at a path in the overlay's own document. */
export interface OverlayProblem {
  severity: "error" | "warning";
  code: string;
  message: string;
  path: OverlayPath;
  /** Whether the problem is about the key at `path` or its value. Defaults to the value. */
  where?: "key";
}

export type OverlayReport = (problem: OverlayProblem) => void;

/** A workflow document `resolveExtends` can merge. */
export interface ExtendsEntry {
  /** Display path, used to order cycle reports. */
  file: string;
  /** `metadata.name`. */
  name: string | undefined;
  /** The parsed document. */
  data: unknown;
  /** The same document with integers as `bigint`, when the caller has it (CEL types). */
  typed?: unknown;
}

/** The workflow a file defines once everything it extends has been applied. */
export interface Effective {
  /** The merged `spec`. When `complete` is false it is only what this file itself declares. */
  spec: Rec;
  /** The same, merged from each file's typed data (integers as `bigint`), for CEL types. */
  typed: Rec;
  /** False when a base template could not be found (or the chain loops), so names may be missing. */
  complete: boolean;
}

export interface ExtendsRef {
  name: string;
  version: string | undefined;
}

const EXTENDS_RE = /^([A-Za-z0-9][A-Za-z0-9._-]*)(?:@([A-Za-z0-9._-]+))?$/;

export function parseExtends(s: string): ExtendsRef | undefined {
  const m = EXTENDS_RE.exec(s);
  if (!m) return undefined;
  return { name: m[1] as string, version: m[2] };
}

export function versionOf(e: { data: unknown }): string | undefined {
  const v = isRec(e.data) && isRec(e.data.metadata) ? e.data.metadata.version : undefined;
  return typeof v === "number" || typeof v === "string" ? String(v) : undefined;
}

/** The template an `extends:` names: that version, or the highest one when none is given. */
export function findBaseIn<E extends ExtendsEntry>(
  entries: readonly E[],
  ref: ExtendsRef,
): E | undefined {
  const matches = entries.filter(
    (e) => e.name === ref.name && (ref.version === undefined || versionOf(e) === ref.version),
  );
  // With no version given, take the highest one.
  matches.sort((a, b) => Number(versionOf(b) ?? 0) - Number(versionOf(a) ?? 0));
  return matches[0];
}

export interface ResolveOptions {
  /** True when one file is checked on its own, so a missing base is expected. */
  single?: boolean;
  /** The message for a base that isn't among the entries. */
  unresolved?: (text: string) => string;
}

/**
 * Resolves every entry's `extends:` chain. `report` receives each entry's problems, in the order
 * the merge finds them; a cycle is reported once, on the member whose file name sorts first.
 */
export function resolveExtendsIn<E extends ExtendsEntry>(
  entries: readonly E[],
  report: (entry: E, problem: OverlayProblem) => void,
  options: ResolveOptions = {},
): Map<E, Effective> {
  const effective = new Map<E, Effective>();
  const cycles = new Map<string, E[]>();
  const stack: E[] = [];
  const quiet: OverlayReport = () => {};
  const unresolved =
    options.unresolved ??
    ((text: string) =>
      options.single
        ? `base template ${text} isn't available when one file is checked on its own, so references that could come from it aren't checked`
        : `base template ${text} isn't in .factory/workflows. Pack templates aren't available offline yet, so references that could come from it aren't checked`);

  const compute = (entry: E): Effective => {
    const memo = effective.get(entry);
    if (memo) return memo;
    const r: OverlayReport = (problem) => report(entry, problem);
    const data = (isRec(entry.data) ? entry.data : {}) as Rec;
    const ownSpec = isRec(data.spec) ? data.spec : {};
    const ownTyped = !("typed" in entry)
      ? ownSpec
      : isRec(entry.typed) && isRec(entry.typed.spec)
        ? entry.typed.spec
        : {};
    const ext = data.extends;
    let result: Effective = { spec: ownSpec, typed: ownTyped, complete: true };

    if (ext !== undefined) {
      stack.push(entry);
      result = { spec: ownSpec, typed: ownTyped, complete: false };
      const text = str(ext);
      const ref = text === undefined ? undefined : parseExtends(text);
      if (text === undefined || ref === undefined) {
        r({
          severity: "error",
          code: "extends-invalid",
          message: "`extends` must look like name@version, such as dev.issue-to-pr@7",
          path: ["extends"],
        });
      } else {
        const base = findBaseIn(entries, ref);
        if (base === undefined) {
          r({
            severity: "warning",
            code: "extends-unresolved",
            message: unresolved(text),
            path: ["extends"],
          });
        } else if (stack.includes(base)) {
          const members = stack.slice(stack.indexOf(base));
          const key = members
            .map((m) => m.file)
            .sort()
            .join("|");
          if (!cycles.has(key)) cycles.set(key, members);
        } else {
          const baseEff = compute(base);
          if (baseEff.complete) {
            // The typed merge repeats the real one; its problems are already reported.
            result = {
              spec: applyOverlay(baseEff.spec, ownSpec, r),
              typed: applyOverlay(baseEff.typed, ownTyped, quiet),
              complete: true,
            };
          }
        }
      }
      stack.pop();
    }
    effective.set(entry, result);
    return result;
  };

  for (const entry of entries) compute(entry);

  // Report each cycle once, on the member whose file name sorts first.
  for (const members of cycles.values()) {
    const first = [...members].sort((a, b) => (a.file < b.file ? -1 : 1))[0] as E;
    const names = members.map((m) => `${m.name}@${versionOf(m) ?? "?"}`);
    const from = members.indexOf(first);
    const ordered = [...names.slice(from), ...names.slice(0, from), names[from]];
    report(first, {
      severity: "error",
      code: "extends-cycle",
      message: `\`extends\` forms a cycle: ${ordered.join(" → ")}`,
      path: ["extends"],
    });
  }
  return effective;
}

function deepMerge(base: unknown, over: unknown): unknown {
  if (isRec(base) && isRec(over)) {
    const out: Rec = { ...base };
    for (const [k, v] of Object.entries(over)) out[k] = k in base ? deepMerge(base[k], v) : v;
    return out;
  }
  return over;
}

/** An overlay value for a list field: `{ add: [...], remove: [...] }`. */
export function isListOp(v: unknown): v is { add?: unknown; remove?: unknown } {
  if (!isRec(v)) return false;
  const keys = Object.keys(v);
  return keys.length > 0 && keys.every((k) => k === "add" || k === "remove");
}

function applyListOp(
  current: unknown,
  op: { add?: unknown; remove?: unknown },
  path: OverlayPath,
  r: OverlayReport,
  label: string,
): unknown[] {
  let list = Array.isArray(current) ? [...current] : [];
  if (Array.isArray(op.remove)) {
    op.remove.forEach((item, j) => {
      const i = list.indexOf(item);
      if (i === -1) {
        r({
          severity: "error",
          code: "overlay-remove-missing",
          message: `can't remove ${JSON.stringify(item)} from ${label}: the base doesn't have it`,
          path: [...path, "remove", j],
        });
      } else {
        list = list.filter((_, k) => k !== i);
      }
    });
  }
  if (Array.isArray(op.add)) {
    op.add.forEach((item, j) => {
      if (list.includes(item)) {
        r({
          severity: "error",
          code: "overlay-add-duplicate",
          message: `can't add ${JSON.stringify(item)} to ${label}: it is already there`,
          path: [...path, "add", j],
        });
      } else {
        list.push(item);
      }
    });
  }
  return list;
}

/** Resolve list edits at policy fields, leaving resolver arguments as ordinary data maps. */
function mergeApprovals(base: unknown, over: Rec, report: OverlayReport): Rec {
  const policies = isRec(base) ? base : {};
  const result = { ...policies };
  for (const [name, patch] of Object.entries(over)) {
    const inherited = policies[name];
    if (!isRec(patch)) {
      result[name] = patch;
      continue;
    }
    const policy = isRec(inherited) ? inherited : {};
    const merged = { ...patch };
    const edit = (field: string[], current: unknown, op: Parameters<typeof applyListOp>[1]) =>
      applyListOp(
        current,
        op,
        ["spec", "approvals", name, ...field],
        report,
        `approval ${JSON.stringify(name)} \`${field.join(".")}\``,
      );
    for (const field of ["exclude", "decisions", "channels"]) {
      const op = patch[field];
      if (!isListOp(op)) continue;
      const defaults =
        field === "exclude"
          ? ALL_EXCLUSIONS
          : field === "decisions"
            ? ["approve", "request_changes", "reject"]
            : [];
      merged[field] = edit([field], policy[field] ?? defaults, op);
    }
    if (isRec(patch.approvers) && isListOp(patch.approvers.static)) {
      merged.approvers = {
        ...patch.approvers,
        static: edit(
          ["approvers", "static"],
          isRec(policy.approvers) ? policy.approvers.static : [],
          patch.approvers.static,
        ),
      };
    }
    result[name] = deepMerge(policy, merged);
  }
  return result;
}

/** Applies an overlay's `spec` to its base's merged `spec`. Paths in reports start at `spec`. */
export function applyOverlay(base: Rec, over: Rec, r: OverlayReport = () => {}): Rec {
  const out: Rec = { ...base };
  for (const [key, value] of Object.entries(over)) {
    if (key === "stages") {
      out.stages = mergeStages(base.stages, value, r);
    } else if (key === "approvals" && isRec(value)) {
      out.approvals = mergeApprovals(base.approvals, value, r);
    } else if (key === "gates" && isRec(value) && isRec(base.gates)) {
      const gates: Rec = { ...base.gates };
      for (const [name, gate] of Object.entries(value)) {
        if (name in base.gates) {
          gates[name] = deepMerge(base.gates[name], gate);
        } else {
          if (isRec(gate) && str(gate.kind) === undefined) {
            r({
              severity: "error",
              code: "overlay-incomplete",
              message: `gate ${JSON.stringify(name)} is new in this overlay, so it needs a \`kind\``,
              path: ["spec", "gates", name],
              where: "key",
            });
          }
          gates[name] = gate;
        }
      }
      out.gates = gates;
    } else {
      out[key] = key in base ? deepMerge(base[key], value) : value;
    }
  }
  return out;
}

function mergeStages(baseStages: unknown, overStages: unknown, r: OverlayReport): unknown {
  if (!Array.isArray(overStages)) return overStages;
  const result: unknown[] = Array.isArray(baseStages) ? [...baseStages] : [];
  const indexOf = (id: string) => result.findIndex((s) => isRec(s) && s.id === id);
  overStages.forEach((stage, i) => {
    if (!isRec(stage)) return;
    const id = str(stage.id);
    if (id === undefined) return;
    const at = ["spec", "stages", i];
    const label = (field: string) => `stage ${JSON.stringify(id)} \`${field}\``;
    const idx = indexOf(id);
    if (idx === -1) {
      if (str(stage.kind) === undefined) {
        r({
          severity: "error",
          code: "overlay-incomplete",
          message: `stage ${JSON.stringify(id)} is new in this overlay, so it needs a \`kind\``,
          path: at,
        });
      }
      const added: Rec = { ...stage };
      for (const [field, v] of Object.entries(stage)) {
        if (isListOp(v)) {
          added[field] = applyListOp([], v, [...at, field], r, label(field));
        }
      }
      result.push(added);
      return;
    }
    const patched: Rec = { ...(result[idx] as Rec) };
    for (const [field, v] of Object.entries(stage)) {
      if (field === "id") continue;
      if (isListOp(v)) {
        patched[field] = applyListOp(patched[field], v, [...at, field], r, label(field));
      } else {
        patched[field] = field in patched ? deepMerge(patched[field], v) : v;
      }
    }
    result[idx] = patched;
  });
  return result;
}
