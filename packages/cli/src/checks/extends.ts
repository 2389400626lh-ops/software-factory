/**
 * The `extends:` merge lives in @agentrail/workflow (P1-18), shared with the engine. This file
 * adapts it to the CLI's workspace and reporters, so problems keep their file, line and column.
 */
import {
  type Effective,
  type ExtendsRef,
  findBaseIn,
  isListOp,
  parseExtends,
  resolveExtendsIn,
  versionOf,
} from "@agentrail/workflow";
import type { Reporter } from "../report.ts";
import { type DocEntry, entriesOf, type Workspace } from "../workspace.ts";

export type { Effective };
export { isListOp, parseExtends, versionOf };

/** The template an `extends:` names: that version, or the highest one when none is given. */
export function findBase(ws: Workspace, ref: ExtendsRef): DocEntry | undefined {
  return findBaseIn(entriesOf(ws, "WorkflowTemplate"), ref);
}

export function resolveExtends(
  ws: Workspace,
  reporters: Map<DocEntry, Reporter>,
): Map<DocEntry, Effective> {
  return resolveExtendsIn(
    entriesOf(ws, "WorkflowTemplate"),
    (entry, p) => {
      const r = reporters.get(entry) as Reporter;
      if (p.severity === "error") r.error(entry, p.code, p.message, p.path, p.where);
      else r.warn(entry, p.code, p.message, p.path, p.where);
    },
    { single: ws.single },
  );
}
