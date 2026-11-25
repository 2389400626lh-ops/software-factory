import { Reporter } from "../report.ts";
import { isRec, type Rec, str } from "../util.ts";
import { type DocEntry, entriesOf, type Workspace } from "../workspace.ts";

/** The workflow a file defines once everything it extends has been applied. */
export interface Effective {
  /** The merged `spec`. When `complete` is false it is only what this file itself declares. */
  spec: Rec;
  /** The same, merged from each file's typed data (integers as `bigint`), for CEL types. */
  typed: Rec;
  /** False when a base template could not be found (or the chain loops), so names may be missing. */
  complete: boolean;
}

interface ExtendsRef {
  name: string;
  version: string | undefined;
}

const EXTENDS_RE = /^([A-Za-z0-9][A-Za-z0-9._-]*)(?:@([A-Za-z0-9._-]+))?$/;

export function parseExtends(s: string): ExtendsRef | undefined {
  const m = EXTENDS_RE.exec(s);
  if (!m) return undefined;
  return { name: m[1] as string, version: m[2] };
}

export function versionOf(e: DocEntry): string | undefined {
  const v = isRec(e.data) && isRec(e.data.metadata) ? e.data.metadata.version : undefined;
  return typeof v === "number" || typeof v === "string" ? String(v) : undefined;
}

/** The template an `extends:` names: that version, or the highest one when none is given. */
export function findBase(ws: Workspace, ref: ExtendsRef): DocEntry | undefined {
  const matches = entriesOf(ws, "WorkflowTemplate").filter(
    (e) => e.name === ref.name && (ref.version === undefined || versionOf(e) === ref.version),
  );
  // With no version given, take the highest one.
  matches.sort((a, b) => Number(versionOf(b) ?? 0) - Number(versionOf(a) ?? 0));
  return matches[0];
}

export function resolveExtends(
  ws: Workspace,
  reporters: Map<DocEntry, Reporter>,
): Map<DocEntry, Effective> {
  const effective = new Map<DocEntry, Effective>();
  const cycles = new Map<string, DocEntry[]>();
  const stack: DocEntry[] = [];

  const compute = (entry: DocEntry): Effective => {
    const memo = effective.get(entry);
    if (memo) return memo;
    const r = reporters.get(entry) as Reporter;
    const data = entry.data as Rec;
    const ownSpec = isRec(data.spec) ? data.spec : {};
    const ownTyped = isRec(entry.typed) && isRec(entry.typed.spec) ? entry.typed.spec : {};
    const ext = data.extends;
    let result: Effective = { spec: ownSpec, typed: ownTyped, complete: true };

    if (ext !== undefined) {
      stack.push(entry);
      result = { spec: ownSpec, typed: ownTyped, complete: false };
      const text = str(ext);
      const ref = text === undefined ? undefined : parseExtends(text);
      if (text === undefined || ref === undefined) {
        r.error(
          entry,
          "extends-invalid",
          "`extends` must look like name@version, such as dev.issue-to-pr@7",
          ["extends"],
        );
      } else {
        const base = findBase(ws, ref);
        if (base === undefined) {
          r.warn(
            entry,
            "extends-unresolved",
            ws.single
              ? `base template ${text} isn't available when one file is checked on its own, so references that could come from it aren't checked`
              : `base template ${text} isn't in .factory/workflows. Pack templates aren't available offline yet, so references that could come from it aren't checked`,
            ["extends"],
          );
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
            const quiet = new Reporter([]);
            result = {
              spec: applyOverlay(baseEff.spec, ownSpec, entry, r),
              typed: applyOverlay(baseEff.typed, ownTyped, entry, quiet),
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

  for (const entry of entriesOf(ws, "WorkflowTemplate")) compute(entry);

  // Report each cycle once, on the member whose file name sorts first.
  for (const members of cycles.values()) {
    const first = [...members].sort((a, b) => (a.file < b.file ? -1 : 1))[0] as DocEntry;
    const names = members.map((m) => `${m.name}@${versionOf(m) ?? "?"}`);
    const from = members.indexOf(first);
    const ordered = [...names.slice(from), ...names.slice(0, from), names[from]];
    (reporters.get(first) as Reporter).error(
      first,
      "extends-cycle",
      `\`extends\` forms a cycle: ${ordered.join(" → ")}`,
      ["extends"],
    );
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
  path: Array<string | number>,
  entry: DocEntry,
  r: Reporter,
  label: string,
): unknown[] {
  let list = Array.isArray(current) ? [...current] : [];
  if (Array.isArray(op.remove)) {
    op.remove.forEach((item, j) => {
      const i = list.indexOf(item);
      if (i === -1) {
        r.error(
          entry,
          "overlay-remove-missing",
          `can't remove ${JSON.stringify(item)} from ${label}: the base doesn't have it`,
          [...path, "remove", j],
        );
      } else {
        list = list.filter((_, k) => k !== i);
      }
    });
  }
  if (Array.isArray(op.add)) {
    op.add.forEach((item, j) => {
      if (list.includes(item)) {
        r.error(
          entry,
          "overlay-add-duplicate",
          `can't add ${JSON.stringify(item)} to ${label}: it is already there`,
          [...path, "add", j],
        );
      } else {
        list.push(item);
      }
    });
  }
  return list;
}

function applyOverlay(base: Rec, over: Rec, entry: DocEntry, r: Reporter): Rec {
  const out: Rec = { ...base };
  for (const [key, value] of Object.entries(over)) {
    if (key === "stages") {
      out.stages = mergeStages(base.stages, value, entry, r);
    } else if (key === "gates" && isRec(value) && isRec(base.gates)) {
      const gates: Rec = { ...base.gates };
      for (const [name, gate] of Object.entries(value)) {
        if (name in base.gates) {
          gates[name] = deepMerge(base.gates[name], gate);
        } else {
          if (isRec(gate) && str(gate.kind) === undefined) {
            r.error(
              entry,
              "overlay-incomplete",
              `gate ${JSON.stringify(name)} is new in this overlay, so it needs a \`kind\``,
              ["spec", "gates", name],
              "key",
            );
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

function mergeStages(
  baseStages: unknown,
  overStages: unknown,
  entry: DocEntry,
  r: Reporter,
): unknown {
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
        r.error(
          entry,
          "overlay-incomplete",
          `stage ${JSON.stringify(id)} is new in this overlay, so it needs a \`kind\``,
          at,
        );
      }
      const added: Rec = { ...stage };
      for (const [field, v] of Object.entries(stage)) {
        if (isListOp(v)) {
          added[field] = applyListOp([], v, [...at, field], entry, r, label(field));
        }
      }
      result.push(added);
      return;
    }
    const patched: Rec = { ...(result[idx] as Rec) };
    for (const [field, v] of Object.entries(stage)) {
      if (field === "id") continue;
      if (isListOp(v)) {
        patched[field] = applyListOp(patched[field], v, [...at, field], entry, r, label(field));
      } else {
        patched[field] = field in patched ? deepMerge(patched[field], v) : v;
      }
    }
    result[idx] = patched;
  });
  return result;
}
