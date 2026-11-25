/**
 * The outputs a stage asks for, where the agent writes them, and how they
 * are checked. Content outputs are files in `.factory-out/` in the checkout
 * (excluded from git); a `git/change` is the checkout itself.
 */
import type { Identifier, RiskTier } from "@agentrail/contracts";
import type { TriageResult } from "@agentrail/workflow";
import { fail, ok, type Step } from "./errors.ts";
import { OUTPUT_DIR } from "./git.ts";

export type OutputKind = "triage" | "text" | "change";

export type PlannedOutput = {
  name: Identifier;
  type: string;
  kind: OutputKind;
  /** Relative to the checkout. Absent for `git/change`. */
  file?: string;
  mediaType?: string;
};

/** Written by the agent when it decides nothing needs doing. Its content is the reason. */
export const NO_OP_FILE = `${OUTPUT_DIR}/no-op.md`;

export const TRIAGE_MEDIA_TYPE = "application/json";
export const TEXT_MEDIA_TYPE = "text/markdown; charset=utf-8";
/** The most bytes a content output may have. */
export const MAX_OUTPUT_BYTES = 1024 * 1024;

/** The output types this executor produces. Anything else is refused before the sandbox starts. */
export function planOutputs(
  outputs: readonly { name: Identifier; type: string }[],
): Step<PlannedOutput[]> {
  const planned: PlannedOutput[] = [];
  for (const { name, type } of outputs) {
    if (!/^[a-z][a-z0-9_]{0,62}$/.test(name)) {
      return fail(
        "invalid_request",
        `output name ${JSON.stringify(name)} is not an identifier`,
        false,
      );
    }
    if (type === "factory/triage") {
      planned.push({
        name,
        type,
        kind: "triage",
        file: `${OUTPUT_DIR}/${name}.json`,
        mediaType: TRIAGE_MEDIA_TYPE,
      });
    } else if (type === "git/change") {
      planned.push({ name, type, kind: "change" });
    } else if (type.startsWith("text/")) {
      planned.push({
        name,
        type,
        kind: "text",
        file: `${OUTPUT_DIR}/${name}.md`,
        mediaType: TEXT_MEDIA_TYPE,
      });
    } else {
      return fail(
        "unsupported_output",
        `output ${name} has type ${type}; an agent stage produces factory/triage, text/* or git/change`,
        false,
      );
    }
  }
  if (planned.filter((o) => o.kind === "change").length > 1) {
    return fail("unsupported_output", "an agent stage produces at most one git/change", false);
  }
  return ok(planned);
}

const RISKS: readonly RiskTier[] = ["low", "medium", "high"];
const TRIAGE_KEYS = new Set(["class", "risk", "summary", "profile", "duplicateOf", "question"]);

/** Checks a parsed triage result. Problems are sentences the agent can act on. */
export function checkTriage(
  value: unknown,
): { ok: true; value: TriageResult } | { ok: false; problems: string[] } {
  const problems: string[] = [];
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return { ok: false, problems: ["the file must hold one JSON object"] };
  }
  const record = value as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (!TRIAGE_KEYS.has(key)) problems.push(`"${key}" is not a triage field`);
  }
  const text = (key: string, required: boolean, max: number) => {
    const v = record[key];
    if (v === undefined) {
      if (required) problems.push(`"${key}" is required`);
      return;
    }
    if (typeof v !== "string" || v.trim() === "")
      problems.push(`"${key}" must be a non-empty string`);
    else if (v.length > max) problems.push(`"${key}" must be at most ${max} characters`);
  };
  text("class", true, 40);
  if (typeof record.class === "string" && !/^[a-z][a-z0-9_-]*$/.test(record.class)) {
    problems.push(`"class" must be a lowercase word such as bugfix, feature or docs`);
  }
  if (!RISKS.includes(record.risk as RiskTier))
    problems.push(`"risk" must be "low", "medium" or "high"`);
  text("summary", true, 4000);
  text("profile", false, 200);
  text("duplicateOf", false, 500);
  text("question", false, 2000);
  if (problems.length > 0) return { ok: false, problems };
  const result: TriageResult = {
    class: record.class as string,
    risk: record.risk as RiskTier,
    summary: (record.summary as string).trim(),
  };
  for (const key of ["profile", "duplicateOf", "question"] as const) {
    const v = record[key];
    if (typeof v === "string") result[key] = v.trim();
  }
  return { ok: true, value: result };
}

/** The JSON the triage artifact stores: fixed key order, two-space indent. */
export function triageJson(result: TriageResult): string {
  const ordered: Record<string, string> = {
    class: result.class,
    risk: result.risk,
    summary: result.summary,
  };
  if (result.profile !== undefined) ordered.profile = result.profile;
  if (result.duplicateOf !== undefined) ordered.duplicateOf = result.duplicateOf;
  if (result.question !== undefined) ordered.question = result.question;
  return `${JSON.stringify(ordered, null, 2)}\n`;
}
