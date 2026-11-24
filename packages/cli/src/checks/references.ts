import { existsSync } from "node:fs";
import { join } from "node:path";
import type { Reporter } from "../report.ts";
import type { Kind } from "../seams.ts";
import { hasTemplate, isRec, matchPath, walkStrings } from "../util.ts";
import { type DocEntry, entriesOf, type Workspace } from "../workspace.ts";
import type { Effective } from "./extends.ts";

type Target =
  | "gate"
  | "approval"
  | "profile"
  | "runner"
  | "stage"
  | "artifact"
  | "workflow"
  | "rubric";

interface Site {
  kind: Kind;
  pattern: string[];
  target: Target;
  /** Defaults to "error". */
  severity?: "error" | "warning";
}

const p = (s: string) => s.split(".");

/**
 * Every place a name refers to something else. One table, so adding a reference is one line.
 * Values that contain a `{{ template }}` are skipped: they can only be resolved at run time.
 */
const SITES: Site[] = [
  { kind: "WorkflowTemplate", pattern: p("spec.stages.*.gates.*"), target: "gate" },
  { kind: "WorkflowTemplate", pattern: p("spec.stages.*.gates.add.*"), target: "gate" },
  { kind: "WorkflowTemplate", pattern: p("spec.stages.*.approval"), target: "approval" },
  { kind: "WorkflowTemplate", pattern: p("spec.stages.*.policy"), target: "approval" },
  { kind: "WorkflowTemplate", pattern: p("spec.stages.*.profile"), target: "profile" },
  { kind: "WorkflowTemplate", pattern: p("spec.stages.*.runner"), target: "runner" },
  { kind: "WorkflowTemplate", pattern: p("spec.defaults.profile"), target: "profile" },
  { kind: "WorkflowTemplate", pattern: p("spec.defaults.runner"), target: "runner" },
  {
    kind: "WorkflowTemplate",
    pattern: p("spec.stages.*.on_gate_fail.feedback_to"),
    target: "stage",
  },
  // Outputs in the plan's own sketch aren't all declared under `artifacts`, so this only warns.
  {
    kind: "WorkflowTemplate",
    pattern: p("spec.approvals.*.binds_to"),
    target: "artifact",
    severity: "warning",
  },
  { kind: "WorkflowTemplate", pattern: p("spec.gates.*.rubric"), target: "rubric" },
  { kind: "Gate", pattern: p("spec.rubric"), target: "rubric" },
  { kind: "TaskProfile", pattern: p("spec.runner"), target: "runner" },
  { kind: "Factory", pattern: p("**.workflow"), target: "workflow" },
  { kind: "Factory", pattern: p("**.profile"), target: "profile" },
  { kind: "Factory", pattern: p("**.runner"), target: "runner" },
];

export function checkReferences(
  ws: Workspace,
  entry: DocEntry,
  kind: Kind,
  effective: Effective | undefined,
  r: Reporter,
): void {
  const names = new Map<Target, Set<string>>();
  const repoNames = (k: Kind) => new Set(entriesOf(ws, k).flatMap((e) => (e.name ? [e.name] : [])));
  names.set("profile", repoNames("TaskProfile"));
  names.set("runner", repoNames("Runner"));
  names.set("workflow", repoNames("WorkflowTemplate"));
  // Names that can come from a base template are only known when the whole chain resolved.
  const known = effective?.complete ?? true;
  if (kind === "WorkflowTemplate") {
    const spec = effective?.spec ?? {};
    const keys = (v: unknown) => (isRec(v) ? Object.keys(v) : []);
    names.set("gate", new Set([...repoNames("Gate"), ...keys(spec.gates)]));
    names.set("approval", new Set([...repoNames("ApprovalPolicy"), ...keys(spec.approvals)]));
    names.set("artifact", new Set(keys(spec.artifacts)));
    names.set(
      "stage",
      new Set(
        Array.isArray(spec.stages)
          ? spec.stages.flatMap((s) => (isRec(s) && typeof s.id === "string" ? [s.id] : []))
          : [],
      ),
    );
  }
  const needsBase: Target[] = ["gate", "approval", "artifact", "stage"];

  walkStrings(entry.data, (path, value) => {
    for (const site of SITES) {
      if (site.kind !== kind || !matchPath(site.pattern, path)) continue;
      if (hasTemplate(value)) return;
      if (!known && needsBase.includes(site.target)) return;
      const severity = site.severity ?? "error";
      if (site.target === "rubric") {
        if (!existsSync(join(ws.root, value))) {
          r.add(
            entry,
            severity,
            "missing-rubric",
            `rubric file ${value} not found under ${ws.rootDisplay}/`,
            path,
          );
        }
        return;
      }
      if (site.target === "workflow") {
        const bare = value.split("@")[0] as string;
        if (!names.get("workflow")?.has(bare)) {
          r.add(
            entry,
            severity,
            "unknown-workflow",
            `no workflow named ${JSON.stringify(value)} in .factory/workflows`,
            path,
          );
        }
        return;
      }
      if (!names.get(site.target)?.has(value)) {
        r.add(entry, severity, `unknown-${site.target}`, unknownMessage(site.target, value), path);
      }
      return;
    }
  });
}

function unknownMessage(target: Target, value: string): string {
  const q = JSON.stringify(value);
  switch (target) {
    case "gate":
      return `unknown gate ${q}: not defined in this workflow's \`gates\` or in .factory/gates/`;
    case "approval":
      return `unknown approval policy ${q}: not defined in this workflow's \`approvals\` or in .factory/approvals/`;
    case "profile":
      return `unknown task profile ${q}: no file in .factory/profiles/ has that metadata.name`;
    case "runner":
      return `unknown runner ${q}: no file in .factory/runners/ has that metadata.name`;
    case "stage":
      return `unknown stage ${q}: no stage in this workflow has that id`;
    case "artifact":
      return `${q} isn't declared under \`spec.artifacts\``;
    default:
      return `unknown ${target} ${q}`;
  }
}
