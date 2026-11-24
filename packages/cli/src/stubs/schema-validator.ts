import type { Kind, SchemaIssue, SchemaValidator } from "../seams.ts";

/**
 * Placeholder until P0-01's schemas merge. It checks only the outline of a document: the envelope
 * (`apiVersion`, `kind`, `metadata.name`, `spec`) and the shape of a workflow's stage list. It
 * knows nothing about each kind's own fields.
 */

export const API_VERSION = "factory/v1beta1";

const STAGE_KINDS = [
  "agent",
  "gate",
  "approval",
  "effect",
  "verify_live",
  "spawn",
  "wait",
  "fanout",
  "loop",
];

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function validateStub(kind: Kind, doc: unknown): SchemaIssue[] {
  const issues: SchemaIssue[] = [];
  if (!isRecord(doc)) {
    return [{ path: "", message: "must be a mapping" }];
  }
  if (doc.apiVersion === undefined) {
    issues.push({ path: "", message: `missing required property "apiVersion"` });
  } else if (doc.apiVersion !== API_VERSION) {
    issues.push({ path: "/apiVersion", message: `must be "${API_VERSION}"` });
  }
  if (kind !== "Factory" || doc.metadata !== undefined) {
    const meta = doc.metadata;
    if (meta === undefined) {
      issues.push({ path: "", message: `missing required property "metadata"` });
    } else if (!isRecord(meta)) {
      issues.push({ path: "/metadata", message: "must be a mapping" });
    } else if (typeof meta.name !== "string" || meta.name.length === 0) {
      issues.push({
        path: meta.name === undefined ? "/metadata" : "/metadata/name",
        message: `"metadata.name" must be a non-empty string`,
      });
    }
  }
  const spec = doc.spec;
  if (spec === undefined) {
    // A template that extends another may be a pure overlay, but it still needs a spec to overlay.
    if (kind !== "Factory") issues.push({ path: "", message: `missing required property "spec"` });
  } else if (!isRecord(spec)) {
    issues.push({ path: "/spec", message: "must be a mapping" });
  }
  if (kind === "WorkflowTemplate" && isRecord(spec)) {
    if (doc.extends !== undefined && typeof doc.extends !== "string") {
      issues.push({ path: "/extends", message: "must be a string such as dev.issue-to-pr@7" });
    }
    const stages = spec.stages;
    if (stages === undefined) {
      if (doc.extends === undefined) {
        issues.push({ path: "/spec", message: `missing required property "stages"` });
      }
    } else if (!Array.isArray(stages)) {
      issues.push({ path: "/spec/stages", message: "must be a list" });
    } else {
      stages.forEach((stage, i) => {
        const at = `/spec/stages/${i}`;
        if (!isRecord(stage)) {
          issues.push({ path: at, message: "must be a mapping" });
          return;
        }
        if (typeof stage.id !== "string" || stage.id.length === 0) {
          issues.push({
            path: stage.id === undefined ? at : `${at}/id`,
            message: `"id" must be a non-empty string`,
          });
        }
        if (stage.kind !== undefined && !STAGE_KINDS.includes(String(stage.kind))) {
          issues.push({
            path: `${at}/kind`,
            message: `must be one of: ${STAGE_KINDS.join(", ")}`,
          });
        }
      });
    }
  }
  return issues;
}

export const stubSchemaValidator: SchemaValidator = {
  name: "stub",
  stub: true,
  validate: validateStub,
};
