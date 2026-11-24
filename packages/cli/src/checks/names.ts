import type { Reporter } from "../report.ts";
import type { Kind } from "../seams.ts";
import { isRec } from "../util.ts";
import { type DocEntry, entriesOf, type Workspace } from "../workspace.ts";

const NAMED: Kind[] = [
  "WorkflowTemplate",
  "Gate",
  "ApprovalPolicy",
  "TaskProfile",
  "Runner",
  "Pool",
];

export function templateKey(entry: DocEntry): string | undefined {
  if (entry.name === undefined) return undefined;
  const v =
    isRec(entry.data) && isRec(entry.data.metadata) ? entry.data.metadata.version : undefined;
  return typeof v === "number" || typeof v === "string" ? `${entry.name}@${v}` : entry.name;
}

/** Names must be unique per kind, and should match the file name. */
export function checkNames(ws: Workspace, reporters: Map<DocEntry, Reporter>) {
  for (const kind of NAMED) {
    const seen = new Map<string, DocEntry>();
    for (const e of entriesOf(ws, kind)) {
      if (e.name === undefined) continue;
      const key = kind === "WorkflowTemplate" ? (templateKey(e) as string) : e.name;
      const r = reporters.get(e) as Reporter;
      const prior = seen.get(key);
      if (prior) {
        r.error(
          e,
          "duplicate-name",
          `${kind} ${JSON.stringify(key)} is already defined in ${prior.file}`,
          ["metadata", "name"],
        );
      } else {
        seen.set(key, e);
      }
      // Convention: the file name is exactly metadata.name (gates/protected_paths.yaml).
      const stem = e.file.replace(/^.*\//, "").replace(/\.ya?ml$/i, "");
      if (!ws.single && stem !== e.name) {
        r.warn(
          e,
          "name-filename-mismatch",
          `metadata.name ${JSON.stringify(e.name)} doesn't match the file name ${JSON.stringify(stem)}`,
          ["metadata", "name"],
        );
      }
    }
  }
}
