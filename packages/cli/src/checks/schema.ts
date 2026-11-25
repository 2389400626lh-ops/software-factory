import type { Reporter } from "../report.ts";
import { isRecordKind, KINDS, type Kind, type SchemaValidator } from "../seams.ts";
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
    r.add(entry, "error", "schema", "the document must be a mapping", [], "value", {
      hint: "Rewrite the file as a mapping with `apiVersion: factory/v1beta1`, `kind:`, `metadata:` and `spec:`.",
    });
    return undefined;
  }
  if (isRecordKind(entry.dirKind)) {
    // Runtime records carry no `kind`; the location (or --kind) chose the schema.
    report(entry, entry.dirKind, schemas, r);
    return entry.dirKind;
  }
  const declared = str(data.kind);
  if (entry.dirKind === undefined) {
    r.error(
      entry,
      "unknown-kind",
      data.kind === undefined
        ? `missing required property "kind"; pass --kind to say which schema applies`
        : `unknown kind ${JSON.stringify(data.kind)}; expected one of: ${KINDS.join(", ")}`,
      data.kind === undefined ? [] : ["kind"],
    );
    return undefined;
  }
  if (data.kind === undefined) {
    r.add(
      entry,
      "error",
      "schema",
      `missing required property "kind" (expected ${entry.dirKind})`,
      [],
      "value",
      { hint: `Add \`kind: ${entry.dirKind}\` at the top level of the file.` },
    );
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
  report(entry, entry.kind as Kind, schemas, r);
  return entry.kind;
}

function report(entry: DocEntry, kind: Kind, schemas: SchemaValidator, r: Reporter): void {
  for (const issue of schemas.validate(kind, entry.data)) {
    r.add(entry, "error", "schema", issue.message, pointerToPath(issue.path), issue.at ?? "value", {
      ...(issue.keyword === undefined ? {} : { keyword: issue.keyword }),
      ...(issue.params === undefined ? {} : { params: issue.params }),
    });
  }
}
