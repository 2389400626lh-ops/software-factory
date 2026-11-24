/**
 * The judge's output schema and its strict validation.
 *
 * The same schema object goes to the model (as the vendor's structured-output schema) and to
 * the validator, so what we ask for and what we accept can't drift apart. Every property is
 * required and nothing else is allowed; optional values are `null`, which keeps the schema
 * usable with OpenAI's strict mode.
 */
import type { ErrorObject, ValidateFunction } from "ajv";
import Ajv2020 from "ajv/dist/2020.js";
import type { JudgeOutput } from "./types.ts";

export const OUTPUT_SCHEMA_NAME = "judge_verdict";

export const MAX_FINDINGS = 50;
export const MAX_FINDING_MESSAGE = 2000;

export const OUTPUT_SCHEMA: Record<string, unknown> = {
  type: "object",
  additionalProperties: false,
  required: ["verdict", "findings", "confidence"],
  properties: {
    verdict: {
      type: "string",
      enum: ["pass", "fail", "inconclusive"],
      description:
        "pass: the change meets the rubric. fail: it does not. inconclusive: you can't tell from what you were shown.",
    },
    findings: {
      type: "array",
      maxItems: MAX_FINDINGS,
      items: {
        type: "object",
        additionalProperties: false,
        required: ["severity", "message", "path", "line"],
        properties: {
          severity: { type: "string", enum: ["info", "low", "medium", "high"] },
          message: { type: "string", minLength: 1, maxLength: MAX_FINDING_MESSAGE },
          path: {
            type: ["string", "null"],
            description: "A changed file's path, or null.",
          },
          line: {
            type: ["integer", "null"],
            minimum: 1,
            description: "A line in the head version of `path`, or null.",
          },
        },
      },
    },
    confidence: {
      type: "number",
      minimum: 0,
      maximum: 1,
      description: "How sure you are of the verdict, from 0 to 1.",
    },
  },
};

// Ajv's CommonJS default export, as packages/contracts uses it.
const AjvCtor = Ajv2020 as unknown as new (
  opts: Record<string, unknown>,
) => { compile(schema: unknown): ValidateFunction };

let compiled: ValidateFunction | undefined;
function validator(): ValidateFunction {
  compiled ??= new AjvCtor({ allErrors: true, strict: true, allowUnionTypes: true }).compile(
    OUTPUT_SCHEMA,
  );
  return compiled;
}

export type ParseResult = { ok: true; output: JudgeOutput } | { ok: false; error: string };

/**
 * Parses and validates a model answer. Only a bare JSON object is accepted: no prose around it,
 * no code fences. Errors name the schema rule that failed, never echo the model's text.
 */
export function parseJudgeOutput(text: string): ParseResult {
  const trimmed = text.trim();
  if (!trimmed.startsWith("{") || !trimmed.endsWith("}")) {
    return { ok: false, error: "answer is not a bare JSON object" };
  }
  let value: unknown;
  try {
    value = JSON.parse(trimmed);
  } catch {
    return { ok: false, error: "answer is not valid JSON" };
  }
  const validate = validator();
  if (!validate(value)) {
    return { ok: false, error: describe(validate.errors ?? []) };
  }
  return { ok: true, output: value as JudgeOutput };
}

function describe(errors: ErrorObject[]): string {
  const parts = errors.slice(0, 5).map((e) => `${e.instancePath || "/"} ${e.message ?? "invalid"}`);
  return `answer does not match the schema: ${parts.join("; ")}`;
}
