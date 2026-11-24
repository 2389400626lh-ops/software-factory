import type { Reporter } from "../report.ts";
import { KINDS, type Kind, type SchemaValidator } from "../seams.ts";
import { pointerToPath } from "../source.ts";
import { isRec, str } from "../util.ts";
import type { DocEntry } from "../workspace.ts";

/**
 * Runs the schema seam over one document. Returns the kind to use for the checks that follow, or
 * undefined if the document can't be checked further.
 */
export function checkSchema(
  entry: DocEntry,
  schemas: SchemaValidator,
  r: Reporter,
): Kind | undefined {
  if (!entry.parsed) return undefined;
  const data = entry.data;
  if (!isRec(data)) {
    r.error(entry, "schema", "the document must be a mapping");
    return undefined;
  }
  const declared = str(data.kind);
  if (data.kind === undefined) {
    r.error(entry, "schema", `missing required property "kind" (expected ${entry.dirKind})`);
    return undefined;
  }
  if (!KINDS.some((k) => k === declared)) {
    r.error(
      entry,
      "unknown-kind",
      `unknown kind ${JSON.stringify(data.kind)}; expected one of: ${KINDS.join(", ")}`,
      ["kind"],
    );
    return undefined;
  }
  if (entry.kind !== entry.dirKind) {
    r.error(
      entry,
      "kind-mismatch",
      `kind ${entry.kind} doesn't belong here; files in this location must be kind ${entry.dirKind}`,
      ["kind"],
    );
    return undefined;
  }
  for (const issue of schemas.validate(entry.kind as Kind, data)) {
    r.error(entry, "schema", issue.message, pointerToPath(issue.path), issue.at ?? "value");
  }
  return entry.kind;
}
