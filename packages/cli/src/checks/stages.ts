import type { Reporter } from "../report.ts";
import { isRec, str } from "../util.ts";
import type { DocEntry } from "../workspace.ts";

/** Stage IDs must be unique within a file. (An overlay's IDs that match its base patch it.) */
export function checkStageIds(entry: DocEntry, r: Reporter): void {
  const data = entry.data;
  if (!isRec(data) || !isRec(data.spec) || !Array.isArray(data.spec.stages)) return;
  const first = new Map<string, number>();
  data.spec.stages.forEach((stage, i) => {
    const id = isRec(stage) ? str(stage.id) : undefined;
    if (id === undefined) return;
    const prior = first.get(id);
    if (prior === undefined) {
      first.set(id, i);
      return;
    }
    r.error(
      entry,
      "duplicate-stage-id",
      `stage id ${JSON.stringify(id)} is used more than once (first at spec.stages[${prior}])`,
      ["spec", "stages", i, "id"],
    );
  });
}
