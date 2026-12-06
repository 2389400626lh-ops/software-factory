import type { Reporter } from "../report.ts";
import type { CelChecker, CelSite, Kind } from "../seams.ts";
import { hasTemplate, isRec, matchPath, templateExpressions } from "../util.ts";
import type { DocEntry } from "../workspace.ts";
import { type ScopeWorld, scopeAt } from "./cel-scope.ts";
import { isReferenceSite } from "./references.ts";

interface CelField {
  kind: Kind;
  pattern: string[];
  site: CelSite;
  /** The schema properties (`$defs` name and property) this row covers, for the coverage test. */
  schema: string[];
}

const p = (s: string) => s.split(".");

/**
 * Fields whose whole value is a CEL expression (`format: "cel"` in the schemas). The first
 * matching row wins. `test/cel-fields.test.ts` checks that every such property in the schemas
 * is covered by a row. Any other string with `{{ ... }}` is a template (`format: "cel-template"`).
 */
export const FIELDS: CelField[] = [
  {
    kind: "WorkflowTemplate",
    pattern: p("spec.risk.classify.*.when"),
    site: "risk-classify",
    schema: ["RiskRule.when"],
  },
  {
    kind: "WorkflowTemplate",
    pattern: p("spec.intake.sources.*.when"),
    site: "condition",
    schema: ["IntakeSourceFields.when"],
  },
  {
    kind: "WorkflowTemplate",
    pattern: p("spec.stages.**.when"),
    site: "stage-when",
    schema: ["StageCommon.when", "StagePatch.when", "WaitStage.event.when"],
  },
  {
    kind: "WorkflowTemplate",
    pattern: p("spec.stages.**.until"),
    site: "stage-when",
    schema: ["WaitStage.until", "LoopStage.until", "StagePatch.until"],
  },
  {
    kind: "WorkflowTemplate",
    pattern: p("spec.gates.*.pass_when"),
    site: "condition",
    schema: ["PolicyGate.pass_when", "LlmJudgeGate.pass_when", "BenchCompareGate.pass_when"],
  },
  {
    kind: "WorkflowTemplate",
    pattern: p("spec.approvals.*.approvers.policy"),
    site: "condition",
    schema: ["Approvers.policy"],
  },
  {
    kind: "WorkflowTemplate",
    pattern: p("spec.approvals.*.quorum.*.approvers.policy"),
    site: "condition",
    schema: ["Approvers.policy"],
  },
  {
    kind: "WorkflowTemplate",
    pattern: p("spec.approvals.*.quorum.*.when"),
    site: "condition",
    schema: ["QuorumGroup.when"],
  },
  {
    kind: "Gate",
    pattern: p("spec.pass_when"),
    site: "condition",
    schema: ["PolicyGate.pass_when", "LlmJudgeGate.pass_when", "BenchCompareGate.pass_when"],
  },
  {
    kind: "ApprovalPolicy",
    pattern: p("spec.approvers.policy"),
    site: "condition",
    schema: ["Approvers.policy"],
  },
  {
    kind: "ApprovalPolicy",
    pattern: p("spec.quorum.*.approvers.policy"),
    site: "condition",
    schema: ["Approvers.policy"],
  },
  {
    kind: "ApprovalPolicy",
    pattern: p("spec.quorum.*.when"),
    site: "condition",
    schema: ["QuorumGroup.when"],
  },
  {
    kind: "TaskProfile",
    pattern: p("spec.match"),
    site: "condition",
    schema: ["TaskProfileSpec.match"],
  },
  {
    kind: "Factory",
    pattern: p("spec.routing.*.when"),
    site: "condition",
    schema: ["RoutingRule.when"],
  },
  {
    kind: "Factory",
    pattern: p("spec.intake.sources.*.when"),
    site: "condition",
    schema: ["IntakeSourceFields.when"],
  },
  {
    kind: "ModelRouter",
    pattern: p("spec.rules.*.when"),
    site: "condition",
    schema: ["ModelRouterRule.when"],
  },
];

/** Kinds that can hold CEL. Runtime records are data, not definitions. */
const CHECKED: ReadonlySet<Kind> = new Set([
  "Factory",
  "WorkflowTemplate",
  "Gate",
  "ApprovalPolicy",
  "TaskProfile",
  "Runner",
  "Pool",
  "ModelRouter",
]);

/** The name a checker error is about: `undeclared reference to 'plan'`, `undefined field 'x'`. */
function subjectOf(message: string): string | undefined {
  return /(?:undeclared reference to|undefined field) '([^']+)'/.exec(message)?.[1];
}

/** Checks every CEL expression in a document: whole-value fields, and `{{ ... }}` templates. */
export function checkCel(
  entry: DocEntry,
  kind: Kind,
  cel: CelChecker,
  world: ScopeWorld,
  r: Reporter,
): void {
  if (!CHECKED.has(kind)) return;
  const field = (path: ReadonlyArray<string | number>) =>
    FIELDS.find((f) => f.kind === kind && matchPath(f.pattern, path));

  const run = (
    path: ReadonlyArray<string | number>,
    expression: string,
    site: CelSite,
    expect: "bool" | "string" | "any",
    label: string,
  ) => {
    const scope = scopeAt(world, entry, kind, path);
    const result = cel.check({ expression, site, expect, variables: scope.variables });
    if (!result.ok) {
      const where = result.offset === undefined ? "" : ` (at character ${result.offset})`;
      const message = result.message.replace(" (in container '')", "");
      const subject = subjectOf(message);
      const hint = subject === undefined ? undefined : scope.hints.get(subject);
      r.error(
        entry,
        "cel-error",
        `${label}: ${message}${where}${hint ? `. Note: ${hint}` : ""}`,
        path,
      );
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
        run(path, value, f.site, "bool", `CEL expression ${JSON.stringify(value)}`);
      }
      return;
    }
    if (typeof value === "string") {
      if (hasTemplate(value)) {
        // A whole-value template in a reference names something, so it must yield a string.
        const whole =
          /^\s*\{\{[\s\S]*\}\}\s*$/.test(value) && templateExpressions(value).length === 1;
        const expect = whole && isReferenceSite(kind, path) ? "string" : "any";
        for (const expr of templateExpressions(value)) {
          run(path, expr, "template", expect, `template expression ${JSON.stringify(expr)}`);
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
