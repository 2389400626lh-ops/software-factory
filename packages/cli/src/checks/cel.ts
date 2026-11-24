import type { Reporter } from "../report.ts";
import type { CelChecker, CelSite, Kind } from "../seams.ts";
import { hasTemplate, isRec, matchPath, templateExpressions } from "../util.ts";
import type { DocEntry } from "../workspace.ts";

interface CelField {
  kind: Kind;
  pattern: string[];
  site: CelSite;
}

const p = (s: string) => s.split(".");

/**
 * Fields whose whole value is a CEL expression. The first matching row wins, so list the
 * specific ones before the catch-alls. Which fields these are will follow P0-01's schemas.
 */
const FIELDS: CelField[] = [
  { kind: "WorkflowTemplate", pattern: p("spec.risk.classify.*.when"), site: "risk-classify" },
  { kind: "WorkflowTemplate", pattern: p("spec.stages.*.when"), site: "stage-when" },
  { kind: "WorkflowTemplate", pattern: p("spec.gates.*.expression"), site: "condition" },
  { kind: "WorkflowTemplate", pattern: p("spec.gates.*.pass_when"), site: "condition" },
  { kind: "WorkflowTemplate", pattern: p("spec.**.when"), site: "condition" },
  { kind: "Gate", pattern: p("spec.expression"), site: "condition" },
  { kind: "Gate", pattern: p("spec.pass_when"), site: "condition" },
  { kind: "Gate", pattern: p("spec.**.when"), site: "condition" },
  { kind: "ApprovalPolicy", pattern: p("spec.**.when"), site: "condition" },
  { kind: "TaskProfile", pattern: p("spec.**.when"), site: "condition" },
  { kind: "Factory", pattern: p("**.when"), site: "condition" },
];

/** Checks every CEL expression in a document: whole-value fields, and `{{ ... }}` templates. */
export function checkCel(entry: DocEntry, kind: Kind, cel: CelChecker, r: Reporter): void {
  const field = (path: ReadonlyArray<string | number>) =>
    FIELDS.find((f) => f.kind === kind && matchPath(f.pattern, path));

  const run = (
    path: ReadonlyArray<string | number>,
    expression: string,
    site: CelSite,
    label: string,
  ) => {
    const result = cel.check({ expression, site, expect: site === "template" ? "any" : "bool" });
    if (!result.ok) {
      const where = result.offset === undefined ? "" : ` (at character ${result.offset})`;
      r.error(entry, "cel-error", `${label}: ${result.message}${where}`, path);
    } else if (!result.typeChecked) {
      r.warn(entry, "cel-not-type-checked", `${label} not type-checked yet`, path);
    }
  };

  const visit = (value: unknown, path: Array<string | number>) => {
    const f = field(path);
    if (f) {
      if (typeof value !== "string") {
        r.error(entry, "cel-error", "this must be a CEL expression written as a string", path);
      } else {
        run(path, value, f.site, `CEL expression ${JSON.stringify(value)}`);
      }
      return;
    }
    if (typeof value === "string") {
      if (hasTemplate(value)) {
        for (const expr of templateExpressions(value)) {
          run(path, expr, "template", `template expression ${JSON.stringify(expr)}`);
        }
      }
    } else if (Array.isArray(value)) {
      value.forEach((v, i) => {
        visit(v, [...path, i]);
      });
    } else if (isRec(value)) {
      for (const [k, v] of Object.entries(value)) visit(v, [...path, k]);
    }
  };
  visit(entry.data, []);
}
