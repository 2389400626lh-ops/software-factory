/**
 * The two seams `factory validate` is built behind.
 *
 * - `SchemaValidator`: JSON Schema validation of one parsed document. Backed by P0-01's
 *   `validate(kind, doc)` from `@agentrail/contracts` once that merges.
 * - `CelChecker`: type-checks one CEL expression. Backed by P0-10's `compile(expr, env)` from
 *   `@agentrail/cel` once that merges.
 *
 * Both are plain interfaces with no dependency on the CLI internals, so swapping an implementation
 * is a change to `defaults.ts` only (see README, "Switching to the real implementations").
 */

/** The document kinds that appear in `.factory/`. Values match the `kind:` field in the YAML. */
export type Kind =
  | "Factory"
  | "WorkflowTemplate"
  | "Gate"
  | "ApprovalPolicy"
  | "TaskProfile"
  | "Runner";

export const KINDS: readonly Kind[] = [
  "Factory",
  "WorkflowTemplate",
  "Gate",
  "ApprovalPolicy",
  "TaskProfile",
  "Runner",
];

export interface SchemaIssue {
  /** RFC 6901 JSON pointer to the offending node in the document ("" is the root). */
  path: string;
  message: string;
  /** Point at the property name instead of its value (for example an unknown property). */
  at?: "key" | "value";
}

export interface SchemaValidator {
  /** Short name shown in the output footer, such as "stub" or "contracts v1beta1". */
  readonly name: string;
  /** True while this is a placeholder. The CLI says so in its output. */
  readonly stub: boolean;
  /** Returns the problems found; an empty array means the document is valid. */
  validate(kind: Kind, doc: unknown): SchemaIssue[];
}

/** Where in a factory definition an expression sits. It decides which variables are in scope. */
export type CelSite =
  /** `risk.classify[].when`: sees `work` and `change`, yields a bool. */
  | "risk-classify"
  /** A stage's `when`: sees `work`, `change`, `risk` and `run`, yields a bool. */
  | "stage-when"
  /** Any other condition (`when` elsewhere, a policy gate or approver rule): yields a bool. */
  | "condition"
  /** The inside of a `{{ ... }}` template: any result type. */
  | "template";

export interface CelCheckRequest {
  expression: string;
  site: CelSite;
  /** The result type the site needs. */
  expect: "bool" | "any";
}

export type CelCheckResult =
  | {
      ok: true;
      /** False when the checker only looked at the shape of the string, not the types. */
      typeChecked: boolean;
      /** The inferred result type, when the checker knows it. */
      type?: string;
    }
  | {
      ok: false;
      message: string;
      /** Character offset into `expression`, when the checker knows it. */
      offset?: number;
    };

export interface CelChecker {
  readonly name: string;
  readonly stub: boolean;
  check(request: CelCheckRequest): CelCheckResult;
}

export interface Seams {
  schemas: SchemaValidator;
  cel: CelChecker;
}
