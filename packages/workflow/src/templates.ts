/**
 * The built-in workflow templates. Each is written in YAML under templates/ and embedded from its
 * generated JSON twin (scripts/templates.ts), so it needs no YAML parser or file read at run time.
 */
import type { WorkflowDefinition } from "@agentrail/contracts";
import devIssueToPr from "../templates/dev.issue-to-pr.json" with { type: "json" };

export function builtinTemplates(): WorkflowDefinition[] {
  return [structuredClone(devIssueToPr) as WorkflowDefinition];
}

/** The built-in `dev.issue-to-pr` template, as a fresh copy. */
export function devIssueToPrTemplate(): WorkflowDefinition {
  return structuredClone(devIssueToPr) as WorkflowDefinition;
}
