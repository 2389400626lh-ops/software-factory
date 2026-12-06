import { describe, expect, it } from "vitest";
import {
  ANNOTATION_KEYWORDS,
  API_VERSION,
  loadSchemas,
  SCHEMA_BASE_URL,
  SCHEMA_VERSION,
  type SchemaKind,
  schemaIdFor,
  validate,
} from "../src/index.ts";
import {
  isObject,
  type Json,
  listFiles,
  readText,
  resolvePointer,
  schemaDir,
  schemaEnum,
  walk,
} from "./support.ts";

const schemas = loadSchemas();
const byId = new Map(schemas.map((entry) => [entry.id, entry.schema]));
const defs = (name: string): Json => {
  const schema = schemas.find((entry) => entry.name === name)?.schema;
  if (!schema || !isObject(schema.$defs)) {
    throw new Error(`no $defs in ${name}`);
  }
  return schema.$defs;
};

/** Schemas whose property names are config keys (snake_case) or record fields (camelCase). */
const CONFIG = [
  "factory",
  "agent",
  "workflow-template",
  "stage",
  "gate",
  "approval-policy",
  "runner",
  "pool",
  "task-profile",
  "team-policy",
  "router",
  "benchmark-suite",
];
const RUNTIME = [
  "domain",
  "work-item",
  "artifact-manifest",
  "event-envelope",
  "events",
  "inbox-item",
  "run-summary",
  "evidence-card",
  "ledger-entry",
  "user",
];

describe("schema files", () => {
  it("are all loaded, and the loaded copies match the files", () => {
    const files = listFiles(schemaDir, ".schema.json").filter((file) => !file.includes("/"));
    expect(files).toEqual(schemas.map((entry) => `${entry.name}.schema.json`).sort());
    for (const entry of schemas) {
      expect(JSON.parse(readText(`${schemaDir}/${entry.name}.schema.json`))).toEqual(entry.schema);
    }
  });

  it("use JSON Schema 2020-12 and the stable $id scheme", () => {
    expect(SCHEMA_BASE_URL).toBe(`https://schemas.agentrail.dev/factory/${SCHEMA_VERSION}/`);
    for (const entry of schemas) {
      expect(entry.schema.$schema).toBe("https://json-schema.org/draft/2020-12/schema");
      expect(entry.schema.$id).toBe(`${SCHEMA_BASE_URL}${entry.name}.schema.json`);
      expect(entry.id).toBe(entry.schema.$id);
      expect(typeof entry.schema.title).toBe("string");
      expect(typeof entry.schema.description).toBe("string");
    }
  });

  it("only contain $refs that resolve", () => {
    for (const entry of schemas) {
      walk(entry.schema, (node, pointer) => {
        if (typeof node.$ref !== "string") {
          return;
        }
        const url = new URL(node.$ref, entry.id);
        const target = byId.get(`${url.origin}${url.pathname}`);
        const resolved = resolvePointer(target, decodeURIComponent(url.hash.slice(1)));
        expect(resolved, `${entry.name}${pointer}: ${node.$ref}`).toBeDefined();
      });
    }
  });

  it("compile under Ajv strict mode for every kind", () => {
    const kinds = schemas.flatMap((entry) => (entry.kind ? [entry.kind] : []));
    expect(kinds).toHaveLength(21);
    for (const kind of kinds) {
      expect(schemaIdFor(kind)).toContain(SCHEMA_BASE_URL);
      expect(validate(kind, null).ok).toBe(false);
    }
    expect(() => schemaIdFor("Nope" as SchemaKind)).toThrow(RangeError);
  });

  it("use only the documented formats and annotation keywords", () => {
    const formats = new Set<unknown>();
    const refTargets = new Set<unknown>();
    const extensions = new Set<string>();
    for (const entry of schemas) {
      walk(entry.schema, (node) => {
        if ("format" in node && typeof node.type === "string") {
          formats.add(node.format);
        }
        if ("x-ref" in node) {
          refTargets.add(node["x-ref"]);
        }
        for (const key of Object.keys(node)) {
          if (key.startsWith("x-")) {
            extensions.add(key);
          }
        }
      });
    }
    expect([...formats].sort()).toEqual(["cel", "cel-template", "date-time", "uri"]);
    expect([...extensions].sort()).toEqual([...ANNOTATION_KEYWORDS].sort());
    expect([...refTargets].sort()).toEqual([
      "approval",
      "artifact",
      "effector",
      "gate",
      "output",
      "pool",
      "profile",
      "router",
      "rubric",
      "runner",
      "stage",
      "workflow",
    ]);
  });

  it("name config keys in snake_case and record fields in camelCase", () => {
    const check = (names: string[], pattern: RegExp, allowed: string[]): void => {
      for (const name of names) {
        const schema = schemas.find((entry) => entry.name === name)?.schema;
        walk(schema, (node, pointer) => {
          if (!isObject(node.properties) || pointer.endsWith("/properties")) {
            return;
          }
          for (const key of Object.keys(node.properties)) {
            if (!allowed.includes(key)) {
              expect(key, `${name}${pointer}`).toMatch(pattern);
            }
          }
        });
      }
    };
    check(CONFIG, /^[a-z][a-z0-9_]*$/, ["apiVersion"]);
    check(RUNTIME, /^[a-z][A-Za-z0-9]*$/, []);
    expect([...CONFIG, ...RUNTIME, "common"].sort()).toEqual(
      schemas.map((entry) => entry.name).sort(),
    );
  });
});

describe("the frozen vocabulary", () => {
  it("has the plan's stage kinds, enforcement levels and gate results", () => {
    expect(schemaEnum("stage", "StageKind")).toEqual([
      "agent",
      "gate",
      "approval",
      "effect",
      "verify_live",
      "spawn",
      "wait",
      "fanout",
      "loop",
    ]);
    expect(schemaEnum("gate", "Enforcement")).toEqual([
      "shadow",
      "advisory",
      "soft_mandatory",
      "hard_mandatory",
    ]);
    expect(schemaEnum("gate", "GateResult")).toEqual([
      "pass",
      "fail",
      "inconclusive",
      "error",
      "waived",
    ]);
    expect(schemaEnum("approval-policy", "Decision")).toEqual([
      "approve",
      "request_changes",
      "edit",
      "reject",
      "respond",
    ]);
    expect((defs("common").ApiVersion as Json).const).toBe(API_VERSION);
  });

  it("has the plan's run statuses and blocked reasons", () => {
    expect(schemaEnum("common", "RunStatus")).toEqual([
      "queued",
      "provisioning",
      "running",
      "verifying",
      "awaiting_approval",
      "approved",
      "applying",
      "verifying_live",
      "awaiting_input",
      "paused",
      "stalled",
      "blocked",
      "rolling_back",
      "succeeded",
      "no_op",
      "rejected",
      "failed",
      "expired",
      "canceled",
      "rolled_back",
    ]);
    expect(schemaEnum("common", "BlockedReason")).toEqual([
      "gate_failed",
      "gate_error",
      "needs_connection",
      "budget_exceeded",
      "no_capacity",
      "waiting_on_dependency",
      "policy_denied",
      "conflict",
      "outcome_unknown",
    ]);
  });
});

describe("tagged unions", () => {
  /** The tag values a schema's `allOf` branches select on, and the definitions they select. */
  const branches = (schema: Json, tag: string): Array<[unknown, string]> =>
    (schema.allOf as Json[]).flatMap((member) => {
      const condition = ((member.if as Json).properties as Json)[tag] as Json;
      return "const" in condition ? [[condition.const, (member.then as Json).$ref as string]] : [];
    });

  it("have one closed branch per stage kind", () => {
    const stage = schemas.find((entry) => entry.name === "stage")?.schema as Json;
    const found = branches(stage, "kind");
    expect(found.map(([kind]) => kind)).toEqual(schemaEnum("stage", "StageKind"));
    for (const [kind, ref] of found) {
      const branch = resolvePointer(stage, ref.slice(1)) as Json;
      expect((branch.properties as Json).kind).toEqual({ const: kind });
      expect(branch.unevaluatedProperties).toBe(false);
    }
  });

  it("have one event schema per event type and version, each the envelope plus a typed payload", () => {
    const catalog = schemas.find((entry) => entry.name === "events")?.schema as Json;
    const types = schemaEnum("events", "EventType") as string[];
    expect(new Set(types).size).toBe(types.length);
    const found = branches(catalog, "type");
    expect([...new Set(found.map(([type]) => type))]).toEqual(types);
    const pairs = new Set<string>();
    for (const [type, ref] of found) {
      expect(type).toMatch(/^[a-z][a-z_]*\.[a-z][a-z_]*$/);
      const event = resolvePointer(catalog, ref.slice(1)) as Json;
      const properties = event.properties as Json;
      expect((event.allOf as Json[])[0]).toEqual({ $ref: "event-envelope.schema.json" });
      expect(properties.type).toEqual({ const: type });
      const version = (properties.typeVersion as Json).const;
      expect([1, 2]).toContain(version);
      expect(pairs.has(type + "@" + version)).toBe(false);
      pairs.add(type + "@" + version);
      const payload = resolvePointer(
        catalog,
        ((properties.payload as Json).$ref as string).slice(1),
      );
      for (const variant of ((payload as Json).oneOf as Json[] | undefined) ?? [payload as Json])
        expect(variant.additionalProperties, `${type} payload`).toBe(false);
    }
  });
});
