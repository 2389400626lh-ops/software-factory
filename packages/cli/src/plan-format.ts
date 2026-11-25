/** `factory plan`'s report as text, Markdown and JSON. */
import { problemJson } from "./format.ts";
import type { Change, DocumentPlan, LayerChanges, PlanDiff } from "./plan-diff.ts";
import type { FileChange } from "./plan-files.ts";
import type { Problem } from "./problems.ts";

export interface PlanRevision {
  /** How the revision was named (`origin/main`, `HEAD`), or null for the working tree. */
  rev: string | null;
  /** The commit id, or null for the working tree. */
  commit: string | null;
  /** `given` on the command line, the `merge-base` with the default branch, or `head`. */
  how: "given" | "merge-base" | "head" | "working-tree";
  /** False when the revision has no `.factory/` directory. */
  exists: boolean;
}

export interface PlanReport extends PlanDiff {
  /** True when the planned configuration validates. */
  ok: boolean;
  /** The `.factory` directory, from the repository top. */
  factoryDir: string;
  base: PlanRevision;
  head: PlanRevision;
  validation: {
    ok: boolean;
    errors: number;
    warnings: number;
    problems: Problem[];
  };
  /**
   * Files in `.factory/` that aren't YAML documents (a protected-paths list, a rubric) and
   * differ between the two sides.
   */
  files: FileChange[];
  /** Files left out of the plan because they hold no usable document. */
  skipped: { base: string[]; head: string[] };
}

const plural = (n: number, word: string, many = `${word}s`) => `${n} ${n === 1 ? word : many}`;
const short = (commit: string | null) => (commit === null ? "" : commit.slice(0, 12));

function revisionLabel(r: PlanRevision): string {
  if (r.how === "working-tree") return "the working tree";
  if (r.how === "merge-base") return `${short(r.commit)} (where HEAD left ${r.rev})`;
  return r.rev !== null && r.rev !== r.commit ? `${r.rev} (${short(r.commit)})` : short(r.commit);
}

const show = JSON.stringify;

function changeLine(c: Change, marks: { add: string; remove: string; change: string }): string {
  switch (c.op) {
    case "add":
      return `${marks.add} ${c.path} = ${show(c.after)}`;
    case "remove":
      return `${marks.remove} ${c.path} = ${show(c.before)}`;
    case "change":
      return `${marks.change} ${c.path}: ${show(c.before)} → ${show(c.after)}`;
    case "reorder":
      return `${marks.change} ${c.path}: order ${(c.before as string[]).join(", ")} → ${(c.after as string[]).join(", ")}`;
  }
}

function layerLabel(layer: LayerChanges): string {
  return layer.role === "own"
    ? `this file (${layer.file})`
    : `inherited from ${layer.source ?? "a base template"} (${layer.file})`;
}

function headline(report: PlanReport): string {
  const { documents: d, values: v } = report.summary;
  const total = d.added + d.removed + d.changed;
  const other = report.files.length;
  if (total === 0)
    return other === 0
      ? "No change to the effective configuration."
      : `No document changes; ${plural(other, "other file")} changed.`;
  const docs = [
    d.changed ? `${d.changed} changed` : "",
    d.added ? `${d.added} added` : "",
    d.removed ? `${d.removed} removed` : "",
  ].filter(Boolean);
  const values = [
    v.added ? `${v.added} added` : "",
    v.changed ? `${v.changed} changed` : "",
    v.removed ? `${v.removed} removed` : "",
    v.reordered ? `${v.reordered} reordered` : "",
  ].filter(Boolean);
  return `${plural(total, "document")} (${docs.join(", ")}); values: ${values.join(", ")}${
    other ? `; ${plural(other, "other file")} changed` : ""
  }.`;
}

function validity(report: PlanReport): string {
  const { validation: v, head } = report;
  if (!head.exists) return `${report.factoryDir}/ does not exist in ${revisionLabel(head)}.`;
  return v.ok
    ? `${report.factoryDir}/ validates${v.warnings ? ` (${plural(v.warnings, "warning")})` : ""}.`
    : `${report.factoryDir}/ does NOT validate: ${plural(v.errors, "error")}. An invalid configuration never applies; the plan below is what the files say.`;
}

function problemLine(p: Problem): string {
  const where = p.line === null ? p.file : `${p.file}:${p.line}:${p.column ?? 1}`;
  const code = p.keyword === undefined ? p.code : `${p.code}:${p.keyword}`;
  return `${where}  ${p.severity}  ${p.message}  [${code}]`;
}

function notes(doc: DocumentPlan): string[] {
  const out: string[] = [];
  if (!doc.complete)
    out.push(
      "its base template isn't available offline, so values the base sets are missing from this plan",
    );
  if (doc.usedBy.length > 0) out.push(`used by: ${doc.usedBy.join(", ")}`);
  return out;
}

/** A changed file's lines, as `+ line` and `- line`. */
function fileLines(file: FileChange): string[] {
  const out = [...file.removed.map((l) => `- ${l}`), ...file.added.map((l) => `+ ${l}`)];
  if (file.truncated)
    out.push(out.length === 0 ? "(not text; compare the files)" : "… more lines differ");
  return out;
}

export function formatPlanText(report: PlanReport): string {
  const lines: string[] = [];
  lines.push(`factory plan: ${revisionLabel(report.base)} → ${revisionLabel(report.head)}`);
  lines.push(validity(report));
  for (const p of report.validation.problems) lines.push(`  ${problemLine(p)}`);
  lines.push(headline(report));
  for (const doc of report.documents) {
    lines.push("");
    lines.push(`${doc.id}  ${doc.status}  ${doc.file}`);
    for (const layer of doc.layers) {
      lines.push(`  ${layerLabel(layer)}`);
      for (const c of layer.changes)
        lines.push(`    ${changeLine(c, { add: "+", remove: "-", change: "~" })}`);
    }
    for (const note of notes(doc)) lines.push(`  ${note}`);
  }
  for (const file of report.files) {
    lines.push("");
    lines.push(`File ${file.path}  ${file.status}`);
    for (const line of fileLines(file)) lines.push(`    ${line}`);
  }
  const skipped = report.skipped.head;
  if (skipped.length > 0) {
    lines.push("");
    lines.push(`Not in the plan (no usable document): ${skipped.join(", ")}`);
  }
  return `${lines.join("\n")}\n`;
}

export const CHECK_TITLE = "Factory config";

/** GitHub renders a check run's summary up to 65,535 characters. */
const SUMMARY_LIMIT = 60_000;

export function formatPlanMarkdown(report: PlanReport): string {
  // Render PR-authored paths, messages and values as literal text in the trusted check.
  const plan = formatPlanText(report)
    .trimEnd()
    .split("\n")
    .map((line) => `    ${line}`)
    .join("\n");
  const bytes = Buffer.from(plan);
  const body =
    bytes.length > SUMMARY_LIMIT
      ? bytes.subarray(0, SUMMARY_LIMIT).toString("utf8") +
        "\n… truncated. Run factory plan for the whole plan."
      : plan.trimEnd();
  return `${body}\n`;
}

export function formatPlanJson(report: PlanReport): string {
  return `${JSON.stringify(
    {
      ...report,
      validation: { ...report.validation, problems: report.validation.problems.map(problemJson) },
    },
    null,
    2,
  )}\n`;
}

/** The check run's one-line title. */
export function checkTitle(report: PlanReport): string {
  if (!report.ok) return `${CHECK_TITLE}: ${plural(report.validation.errors, "error")}`;
  const d = report.summary.documents;
  const total = d.added + d.removed + d.changed;
  if (total === 0)
    return report.files.length === 0
      ? `${CHECK_TITLE}: no effective change`
      : `${CHECK_TITLE}: ${plural(report.files.length, "file")} changed`;
  return `${CHECK_TITLE}: ${plural(total, "document")} changed`;
}
