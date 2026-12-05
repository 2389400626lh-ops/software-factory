import { readFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import asset from "#cel-wasm";
import { type CelEnvironment, type CelScalar, type CelVariables, factoryVariables } from "./env.ts";
import { type CelValue, decodeValue } from "./value.ts";
import { openReactor } from "./wasm.ts";

export {
  type CelShape,
  type Declared,
  fromJsonSchema,
  fromValue,
  intersect,
  type JsonSchemaNode,
  type SchemaDocument,
  toDeclaration,
  toVariables,
  unify,
} from "./declare.ts";
export {
  builtinVariables,
  type CelDeclaration,
  type CelEnvironment,
  type CelScalar,
  type CelVariables,
  factoryVariables,
  gateResultVariables,
} from "./env.ts";
export type { CelValue } from "./value.ts";

export interface CelDiagnostic {
  readonly message: string;
  /** One-based line and Unicode code-point column. Offset is zero-based UTF-16. */
  readonly line: number;
  readonly column: number;
  readonly offset: number;
}

declare const checkedProgram: unique symbol;
export interface CheckedProgram {
  readonly outputType: string;
  readonly [checkedProgram]: true;
}

export type CompileResult =
  | { ok: true; program: CheckedProgram }
  | { ok: false; errors: CelDiagnostic[] };

interface EvaluationError {
  readonly code: string;
  readonly message: string;
}

export type EvaluationResult =
  | { ok: true; value: CelValue }
  | { ok: false; error: EvaluationError };

type WireReply =
  | { handle: number; outputType: string }
  | { errors: Omit<CelDiagnostic, "offset">[] }
  | { value: Parameters<typeof decodeValue>[0] }
  | { error: EvaluationError };

const programs = new WeakMap<CheckedProgram, { handle: number; request: string }>();
let reactor: ReturnType<typeof openReactor> | undefined;

function send(request: object): WireReply {
  reactor ??= openReactor(gunzipSync(readFileSync(asset)));
  return reactor(request) as WireReply;
}

function compileRequest(expression: string, env: CelEnvironment, op: "compile" | "check") {
  return {
    op,
    expression,
    expect: env.expect ?? "bool",
    variables: env.variables ?? factoryVariables,
  };
}

function withPosition(expression: string, issue: Omit<CelDiagnostic, "offset">): CelDiagnostic {
  const lines = expression.split("\n");
  const line = Math.max(1, Math.min(issue.line, lines.length));
  const column = Math.max(0, issue.column);
  const start = lines.slice(0, line - 1).reduce((n, s) => n + s.length + 1, 0);
  const offset =
    start +
    Array.from(lines[line - 1] ?? "")
      .slice(0, column)
      .join("").length;
  return { message: issue.message, line, column: column + 1, offset };
}

function compileFailure(expression: string, reply: WireReply): CelDiagnostic[] {
  const issues =
    "errors" in reply
      ? reply.errors
      : [
          {
            message: "error" in reply ? reply.error.message : "CEL compiler failed",
            line: 1,
            column: 0,
          },
        ];
  return issues.map((issue) => withPosition(expression, issue));
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function compile(expression: string, env: CelEnvironment = {}): CompileResult {
  try {
    const request = compileRequest(expression, env, "compile");
    // Snapshot mutable caller declarations for reloading an evicted program.
    const snapshot = JSON.stringify(request);
    const reply = send(JSON.parse(snapshot));
    if ("handle" in reply) {
      const program = Object.freeze({ outputType: reply.outputType }) as CheckedProgram;
      programs.set(program, { handle: reply.handle, request: snapshot });
      return { ok: true, program };
    }
    return { ok: false, errors: compileFailure(expression, reply) };
  } catch (error) {
    return { ok: false, errors: [{ message: errorMessage(error), line: 1, column: 1, offset: 0 }] };
  }
}

/** Bindings are JSON data. Declared ints require safe JS integers. */
export function evaluate(
  program: CheckedProgram,
  bindings: Readonly<Record<string, unknown>>,
): EvaluationResult {
  const saved = programs.get(program);
  if (!saved)
    return {
      ok: false,
      error: { code: "invalid_program", message: "expected a checked CEL program" },
    };
  try {
    let reply = send({ op: "eval", handle: saved.handle, bindings });
    if ("error" in reply && reply.error.code === "expired") {
      const reloaded = send(JSON.parse(saved.request));
      if (!("handle" in reloaded)) {
        return {
          ok: false,
          error: { code: "engine", message: "could not reload the checked CEL program" },
        };
      }
      saved.handle = reloaded.handle;
      reply = send({ op: "eval", handle: saved.handle, bindings });
    }
    if ("value" in reply) return { ok: true, value: decodeValue(reply.value) };
    if ("error" in reply) return { ok: false, error: reply.error };
    return {
      ok: false,
      error: { code: "engine", message: "CEL returned an invalid evaluation response" },
    };
  } catch (error) {
    return { ok: false, error: { code: "engine", message: errorMessage(error) } };
  }
}

type CelSite =
  | "risk-classify"
  | "stage-when"
  | "condition"
  | "template"
  | "loop-until"
  | "wait-until"
  | "spawn-input";
type CheckRequest = {
  expression: string;
  site: CelSite;
  expect: CelScalar | "any";
  /** The exact declarations in scope. Without them, a fixed table per site is used. */
  variables?: CelVariables;
};

const { work, change, risk, run } = factoryVariables;
const siteVariables = {
  "risk-classify": { work, change },
  "loop-until": factoryVariables,
  "wait-until": { ...factoryVariables, calendar: { in_window: "bool" } },
  "spawn-input": {},
  "stage-when": { work, change, risk, run },
  condition: factoryVariables,
  template: {
    ...factoryVariables,
    triage: { profile: "string" },
    runner: { verify_commands: { test: "string" } },
  },
} as const satisfies Record<CelSite, CelVariables>;

/** Directly usable as the P0-11 CelChecker.check method. */
export function checkExpression(
  request: CheckRequest,
): { ok: true; typeChecked: true; type: string } | { ok: false; message: string; offset: number } {
  try {
    const reply = send(
      compileRequest(
        request.expression,
        {
          expect: request.expect,
          variables: request.variables ?? siteVariables[request.site],
        },
        "check",
      ),
    );
    if ("outputType" in reply) return { ok: true, typeChecked: true, type: reply.outputType };
    const error = compileFailure(request.expression, reply)[0];
    return {
      ok: false,
      message: error?.message ?? "CEL compiler failed",
      offset: error?.offset ?? 0,
    };
  } catch (error) {
    return { ok: false, message: errorMessage(error), offset: 0 };
  }
}
