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
export type DocumentKind =
  | "Factory"
  | "WorkflowTemplate"
  | "Gate"
  | "ApprovalPolicy"
  | "TaskProfile"
  | "Runner"
  | "Pool";

export const KINDS: readonly DocumentKind[] = [
  "Factory",
  "WorkflowTemplate",
  "Gate",
  "ApprovalPolicy",
  "TaskProfile",
  "Runner",
  "Pool",
];

/**
 * Runtime records: events, manifests, work items and read models. A repo never holds them, and
 * they have no `kind` field, so where a file sits (or `--kind`) says which schema applies.
 */
export type RecordKind =
  | "Event"
  | "WorkItem"
  | "ArtifactManifest"
  | "InboxItem"
  | "RunSummary"
  | "EvidenceCard";

export const RECORD_KINDS: readonly RecordKind[] = [
  "Event",
  "WorkItem",
  "ArtifactManifest",
  "InboxItem",
  "RunSummary",
  "EvidenceCard",
];

export type Kind = DocumentKind | RecordKind;

export const isRecordKind = (k: string | undefined): k is RecordKind =>
  RECORD_KINDS.some((r) => r === k);

export interface SchemaIssue {
  /** RFC 6901 JSON pointer to the offending node in the document ("" is the root). */
  path: string;
  message: string;
  /** Point at the property name instead of its value (for example an unknown property). */
  at?: "key" | "value";
  /** The JSON Schema keyword that failed, such as `enum` or `required`. */
  keyword?: string;
  /** The keyword's details, such as `{ missingProperty: "policy" }`. */
  params?: Readonly<Record<string, unknown>>;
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
  /** `risk.classify[].when`: yields a bool. */
  | "risk-classify"
  /** A stage's `when` or `until`: yields a bool. */
  | "stage-when"
  /** Any other condition (`when` elsewhere, a policy gate or approver rule): yields a bool. */
  | "condition"
  /** The inside of a `{{ ... }}` template: any result type. */
  | "template";

/** A CEL declaration: a scalar type name, `[item]` for a list, or a map of fields for a record. */
export type CelDeclaration =
  | "bool"
  | "string"
  | "int"
  | "double"
  | readonly [CelDeclaration]
  | CelVariables;
export interface CelVariables {
  readonly [name: string]: CelDeclaration;
}

export interface CelCheckRequest {
  expression: string;
  site: CelSite;
  /** The result type the site needs. `string` is for a template that names something. */
  expect: "bool" | "string" | "any";
  /**
   * The variables in scope, built from the document and what it references (see
   * `checks/cel-scope.ts`). A checker without them falls back to a fixed table per site.
   */
  variables?: CelVariables;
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
