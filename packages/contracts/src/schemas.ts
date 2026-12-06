/**
 * The v1beta1 JSON Schemas, and validation against them.
 *
 * The schema files in `schemas/v1beta1/` are the source of truth. They are
 * imported as JSON modules, so they end up inside a bundled or compiled binary
 * and validation needs no file system and no network.
 *
 * See docs/decisions/0009-schema-versioning.md.
 */

import type { ErrorObject, ValidateFunction } from "ajv";
import Ajv2020 from "ajv/dist/2020.js";
import addFormats from "ajv-formats";
import agentSchema from "../../../schemas/v1beta1/agent.schema.json" with { type: "json" };
import approvalPolicySchema from "../../../schemas/v1beta1/approval-policy.schema.json" with {
  type: "json",
};
import artifactManifestSchema from "../../../schemas/v1beta1/artifact-manifest.schema.json" with {
  type: "json",
};
import benchmarkSuiteSchema from "../../../schemas/v1beta1/benchmark-suite.schema.json" with {
  type: "json",
};
import commonSchema from "../../../schemas/v1beta1/common.schema.json" with { type: "json" };
import domainSchema from "../../../schemas/v1beta1/domain.schema.json" with { type: "json" };
import eventEnvelopeSchema from "../../../schemas/v1beta1/event-envelope.schema.json" with {
  type: "json",
};
import eventsSchema from "../../../schemas/v1beta1/events.schema.json" with { type: "json" };
import evidenceCardSchema from "../../../schemas/v1beta1/evidence-card.schema.json" with {
  type: "json",
};
import factorySchema from "../../../schemas/v1beta1/factory.schema.json" with { type: "json" };
import gateSchema from "../../../schemas/v1beta1/gate.schema.json" with { type: "json" };
import inboxItemSchema from "../../../schemas/v1beta1/inbox-item.schema.json" with { type: "json" };
import ledgerEntrySchema from "../../../schemas/v1beta1/ledger-entry.schema.json" with {
  type: "json",
};
import poolSchema from "../../../schemas/v1beta1/pool.schema.json" with { type: "json" };
import routerSchema from "../../../schemas/v1beta1/router.schema.json" with { type: "json" };
import runSummarySchema from "../../../schemas/v1beta1/run-summary.schema.json" with {
  type: "json",
};
import runnerSchema from "../../../schemas/v1beta1/runner.schema.json" with { type: "json" };
import stageSchema from "../../../schemas/v1beta1/stage.schema.json" with { type: "json" };
import taskProfileSchema from "../../../schemas/v1beta1/task-profile.schema.json" with {
  type: "json",
};
import teamPolicySchema from "../../../schemas/v1beta1/team-policy.schema.json" with {
  type: "json",
};
import userSchema from "../../../schemas/v1beta1/user.schema.json" with { type: "json" };
import workItemSchema from "../../../schemas/v1beta1/work-item.schema.json" with { type: "json" };
import workflowTemplateSchema from "../../../schemas/v1beta1/workflow-template.schema.json" with {
  type: "json",
};
import type { EventEnvelope } from "./envelope.ts";
import type {
  Agent,
  ApprovalPolicy,
  ArtifactManifest,
  BenchmarkSuite,
  EvidenceCard,
  Factory,
  FactoryEvent,
  Gate,
  InboxItem,
  LedgerEntry,
  ModelRouter,
  Pool,
  Runner,
  RunSummary,
  Stage,
  TaskProfile,
  TeamPolicy,
  User,
  WorkflowTemplate,
  WorkItem,
} from "./generated/index.ts";

export type * from "./generated/index.ts";

/** The `apiVersion` every config document declares. */
export const API_VERSION = "factory/v1beta1";

/** The directory under `schemas/` and the version segment of every `$id`. */
export const SCHEMA_VERSION = "v1beta1";

/** Every schema `$id` is this base plus `<name>.schema.json`. */
export const SCHEMA_BASE_URL = "https://schemas.agentrail.dev/factory/v1beta1/";

/** String formats the schemas use to mark expressions. Neither is evaluated here. */
export const EXPRESSION_FORMATS = ["cel", "cel-template"] as const;

/**
 * Annotation keywords the schemas add to JSON Schema 2020-12.
 *
 * - `x-ref`: the string names another object (a stage, gate, approval, artifact,
 *   output, profile, runner, pool, workflow, effector or rubric). `factory validate`
 *   resolves it.
 * - `x-ts-type`: the TypeScript type the generator emits for a string that a
 *   `pattern` describes more precisely than `string`.
 */
export const ANNOTATION_KEYWORDS = ["x-ref", "x-ts-type"] as const;

export type JsonSchema = { readonly [keyword: string]: unknown };

/** What `validate` can check, and the type a valid document has. */
export interface SchemaTypes {
  Factory: Factory;
  WorkflowTemplate: WorkflowTemplate;
  Stage: Stage;
  Gate: Gate;
  ApprovalPolicy: ApprovalPolicy;
  Runner: Runner;
  Pool: Pool;
  TaskProfile: TaskProfile;
  ModelRouter: ModelRouter;
  BenchmarkSuite: BenchmarkSuite;
  WorkItem: WorkItem;
  ArtifactManifest: ArtifactManifest;
  EventEnvelope: EventEnvelope;
  Event: FactoryEvent;
  InboxItem: InboxItem;
  RunSummary: RunSummary;
  EvidenceCard: EvidenceCard;
  LedgerEntry: LedgerEntry;
  Agent: Agent;
  User: User;
  TeamPolicy: TeamPolicy;
}

export type SchemaKind = keyof SchemaTypes;

/** The kinds a YAML file under `.factory/` can declare in its `kind` field. */
export type DocumentKind =
  | "Factory"
  | "WorkflowTemplate"
  | "Gate"
  | "ApprovalPolicy"
  | "Runner"
  | "Pool"
  | "TaskProfile"
  | "ModelRouter"
  | "BenchmarkSuite";

export interface SchemaEntry {
  /** File name without `.schema.json`, e.g. `workflow-template`. */
  readonly name: string;
  /** The schema's `$id`. */
  readonly id: string;
  /** The kind `validate` accepts for the schema's root, if it has one. */
  readonly kind?: SchemaKind;
  readonly schema: JsonSchema;
}

const entry = (name: string, schema: JsonSchema, kind?: SchemaKind): SchemaEntry => ({
  name,
  id: `${SCHEMA_BASE_URL}${name}.schema.json`,
  schema,
  ...(kind ? { kind } : {}),
});

const SCHEMAS: readonly SchemaEntry[] = [
  entry("common", commonSchema),
  entry("domain", domainSchema),
  entry("factory", factorySchema, "Factory"),
  entry("workflow-template", workflowTemplateSchema, "WorkflowTemplate"),
  entry("stage", stageSchema, "Stage"),
  entry("gate", gateSchema, "Gate"),
  entry("approval-policy", approvalPolicySchema, "ApprovalPolicy"),
  entry("runner", runnerSchema, "Runner"),
  entry("pool", poolSchema, "Pool"),
  entry("task-profile", taskProfileSchema, "TaskProfile"),
  entry("router", routerSchema, "ModelRouter"),
  entry("benchmark-suite", benchmarkSuiteSchema, "BenchmarkSuite"),
  entry("work-item", workItemSchema, "WorkItem"),
  entry("artifact-manifest", artifactManifestSchema, "ArtifactManifest"),
  entry("event-envelope", eventEnvelopeSchema, "EventEnvelope"),
  entry("events", eventsSchema, "Event"),
  entry("inbox-item", inboxItemSchema, "InboxItem"),
  entry("run-summary", runSummarySchema, "RunSummary"),
  entry("evidence-card", evidenceCardSchema, "EvidenceCard"),
  entry("ledger-entry", ledgerEntrySchema, "LedgerEntry"),
  entry("agent", agentSchema, "Agent"),
  entry("user", userSchema, "User"),
  entry("team-policy", teamPolicySchema, "TeamPolicy"),
];

const DOCUMENT_KINDS: ReadonlySet<string> = new Set<DocumentKind>([
  "Factory",
  "WorkflowTemplate",
  "Gate",
  "ApprovalPolicy",
  "Runner",
  "Pool",
  "TaskProfile",
  "ModelRouter",
  "BenchmarkSuite",
]);

/** Every v1beta1 schema, in a stable order. Needs no file system. */
export function loadSchemas(): readonly SchemaEntry[] {
  return SCHEMAS;
}

/** The `$id` of the schema `validate(kind, …)` checks against. */
export function schemaIdFor(kind: SchemaKind): string {
  const found = SCHEMAS.find((s) => s.kind === kind);
  if (!found) {
    throw new RangeError(`unknown schema kind: ${JSON.stringify(kind)}`);
  }
  return found.id;
}

/** The `kind` a parsed config document declares, if it is one of ours. */
export function documentKind(doc: unknown): DocumentKind | undefined {
  if (typeof doc !== "object" || doc === null) {
    return undefined;
  }
  const kind = (doc as { kind?: unknown }).kind;
  return typeof kind === "string" && DOCUMENT_KINDS.has(kind) ? (kind as DocumentKind) : undefined;
}

export interface ValidationIssue {
  /** JSON Pointer (RFC 6901) to the offending value. `""` is the document root. */
  readonly pointer: string;
  /** The JSON Schema keyword that failed, e.g. `required`, `enum`, `unevaluatedProperties`. */
  readonly keyword: string;
  readonly message: string;
  /** Where in the schema the keyword sits. */
  readonly schemaPath: string;
  /** Keyword-specific details, e.g. `{ missingProperty: "policy" }`. */
  readonly params: Readonly<Record<string, unknown>>;
}

export type ValidationResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly errors: readonly ValidationIssue[] };

let ajvInstance: InstanceType<typeof Ajv2020> | undefined;

function ajv(): InstanceType<typeof Ajv2020> {
  if (ajvInstance) {
    return ajvInstance;
  }
  const instance = new Ajv2020({
    allErrors: true,
    strict: true,
    // Conditional branches name properties their parent declares.
    strictRequired: false,
  });
  addFormats(instance, ["date-time", "uri"]);
  for (const format of EXPRESSION_FORMATS) {
    instance.addFormat(format, true);
  }
  for (const keyword of ANNOTATION_KEYWORDS) {
    instance.addKeyword({ keyword, schemaType: "string" });
  }
  for (const { schema } of SCHEMAS) {
    instance.addSchema(schema);
  }
  ajvInstance = instance;
  return instance;
}

function toIssues(errors: readonly ErrorObject[] | null | undefined): ValidationIssue[] {
  const seen = new Set<string>();
  const issues: ValidationIssue[] = [];
  for (const error of errors ?? []) {
    // An `if` error only says "the then-branch failed"; the branch's own errors follow.
    if (error.keyword === "if") {
      continue;
    }
    const key = `${error.instancePath}\u0000${error.schemaPath}`;
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    issues.push({
      pointer: error.instancePath,
      keyword: error.keyword,
      message: error.message ?? error.keyword,
      schemaPath: error.schemaPath,
      params: error.params,
    });
  }
  return issues;
}

function run<T>(validator: ValidateFunction, doc: unknown): ValidationResult<T> {
  if (validator(doc)) {
    return { ok: true, value: doc as T };
  }
  return { ok: false, errors: toIssues(validator.errors) };
}

/**
 * Checks a parsed document against the schema for `kind`.
 *
 * This is the structural check only. It does not type-check CEL, resolve
 * references between documents, or apply `extends`; `factory validate` does.
 */
export function validate<K extends SchemaKind>(
  kind: K,
  doc: unknown,
): ValidationResult<SchemaTypes[K]> {
  return validateRef<SchemaTypes[K]>(schemaIdFor(kind), doc);
}

/**
 * Checks a document against any schema or definition, by reference: an absolute
 * `$id`, or one relative to the v1beta1 base such as
 * `gate.schema.json#/$defs/GateSpec`.
 */
export function validateRef<T = unknown>(ref: string, doc: unknown): ValidationResult<T> {
  const id = new URL(ref, SCHEMA_BASE_URL).href;
  const validator = ajv().getSchema(id);
  if (!validator) {
    throw new RangeError(`no schema at ${id}`);
  }
  return run<T>(validator, doc);
}
