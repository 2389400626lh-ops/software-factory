import { type JsonSchema, loadSchemas, type ValidationIssue, validate } from "@agentrail/contracts";
import type { SchemaIssue, SchemaValidator } from "../seams.ts";

/**
 * P0-01's v1beta1 schemas (`validate(kind, doc)` from @agentrail/contracts), with Ajv's messages
 * rewritten to say what was expected: the allowed values, the missing or unknown property, the
 * expected type, what a pattern means. Unknown-property errors point at the property's key.
 */
export const contractsSchemaValidator: SchemaValidator = {
  name: "contracts v1beta1",
  stub: false,
  validate(kind, doc) {
    const result = validate(kind, doc);
    return result.ok ? [] : toSchemaIssues(result.errors, doc);
  },
};

type Node = { readonly [keyword: string]: unknown };
const isNode = (v: unknown): v is Node => typeof v === "object" && v !== null && !Array.isArray(v);

const quote = (v: unknown) => JSON.stringify(v);
const list = (vs: readonly unknown[]) => vs.map(quote).join(", ");

function firstSentence(s: string): string {
  const m = /^.*?[.!?](?=\s|$)/.exec(s);
  return (m ? m[0] : s).replace(/[.!?]$/, "");
}

let index: { patterns: Map<string, string>; roots: Node[]; properties: Set<string> } | undefined;

/** Every schema root and `$defs` entry, and a description for each pattern that has one. */
function schemaIndex() {
  if (index) return index;
  const patterns = new Map<string, string>();
  const roots: Node[] = [];
  const properties = new Set<string>();
  const walk = (node: unknown) => {
    if (Array.isArray(node)) {
      for (const n of node) walk(n);
      return;
    }
    if (!isNode(node)) return;
    if (isNode(node.properties)) for (const k of Object.keys(node.properties)) properties.add(k);
    if (typeof node.pattern === "string" && typeof node.description === "string") {
      if (!patterns.has(node.pattern)) patterns.set(node.pattern, firstSentence(node.description));
    }
    for (const v of Object.values(node)) walk(v);
  };
  for (const { schema } of loadSchemas()) {
    roots.push(schema);
    const defs = (schema as JsonSchema).$defs;
    if (isNode(defs)) for (const d of Object.values(defs)) if (isNode(d)) roots.push(d);
    walk(schema);
  }
  index = { patterns, roots, properties };
  return index;
}

/**
 * The schema node an error's `schemaPath` names. Ajv gives the path relative to the schema
 * resource it was compiling, which it doesn't name, so this accepts a match only when exactly
 * one schema root or `$defs` entry has that path.
 */
function schemaNodeAt(schemaPath: string): unknown {
  const fragment = schemaPath.slice(schemaPath.indexOf("#") + 1);
  const segments = fragment
    .split("/")
    .slice(1)
    .map((s) => decodeURIComponent(s).replaceAll("~1", "/").replaceAll("~0", "~"));
  const hits = new Set<unknown>();
  for (const root of schemaIndex().roots) {
    let node: unknown = root;
    for (const seg of segments) {
      node =
        isNode(node) || Array.isArray(node) ? (node as Record<string, unknown>)[seg] : undefined;
      if (node === undefined) break;
    }
    if (typeof node === "object" && node !== null) hits.add(node);
  }
  return hits.size === 1 ? [...hits][0] : undefined;
}

/** The node that holds the failing keyword (the error's schemaPath minus its last segment). */
function parentNodeOf(schemaPath: string): Node | undefined {
  const node = schemaNodeAt(schemaPath.replace(/\/[^/]*$/, ""));
  return isNode(node) ? node : undefined;
}

function valueAt(doc: unknown, pointer: string): unknown {
  let node = doc;
  for (const raw of pointer.split("/").slice(1)) {
    const key = raw.replaceAll("~1", "/").replaceAll("~0", "~");
    if (!isNode(node) && !Array.isArray(node)) return undefined;
    node = (node as Record<string, unknown>)[key];
  }
  return node;
}

function typeName(v: unknown): string {
  if (v === null) return "null";
  if (Array.isArray(v)) return "a list";
  if (typeof v === "object") return "a mapping";
  if (typeof v === "number") return Number.isInteger(v) ? "an integer" : "a number";
  return `a ${typeof v}`;
}

const TYPE_WORDS: Record<string, string> = {
  string: "a string",
  integer: "an integer",
  number: "a number",
  boolean: "true or false",
  array: "a list",
  object: "a mapping",
  null: "null",
};

const child = (pointer: string, key: string) =>
  `${pointer}/${key.replaceAll("~", "~0").replaceAll("/", "~1")}`;

/** The properties a `not`, `contains` or `oneOf` branch requires, when that's all it says. */
function describeRequired(node: unknown): string[] | undefined {
  if (!isNode(node) || !Array.isArray(node.required)) return undefined;
  const others = Object.keys(node).filter((k) => k !== "required" && k !== "type");
  return others.length === 0 && (node.type === undefined || node.type === "object")
    ? (node.required as string[])
    : undefined;
}

function patternMessage(pattern: string, value: unknown): string {
  const meaning = schemaIndex().patterns.get(pattern);
  return `${quote(value)} doesn't match ${quote(pattern)}${meaning ? ` (${meaning})` : ""}`;
}

function rewrite(
  e: ValidationIssue,
  doc: unknown,
  all: readonly ValidationIssue[],
): SchemaIssue | undefined {
  const p = e.params;
  const value = valueAt(doc, e.pointer);
  const base = { path: e.pointer, keyword: e.keyword, params: p };
  switch (e.keyword) {
    case "required":
      return { ...base, message: `missing required property ${quote(p.missingProperty)}` };
    case "dependentRequired":
      return {
        ...base,
        message: `missing ${quote(p.missingProperty)}, which is required when ${quote(p.property)} is set`,
      };
    case "additionalProperties":
    case "unevaluatedProperties": {
      const key = String(p.additionalProperty ?? p.unevaluatedProperty);
      const known = parentNodeOf(e.schemaPath)?.properties;
      // Ajv doesn't say which schema an `unevaluatedProperties` error came from, so fall back to
      // every property name in the schemas, with a stricter bar for a match.
      const hint = isNode(known)
        ? suggest(key, Object.keys(known), 2)
        : suggest(key, [...schemaIndex().properties], key.length < 6 ? 1 : 2);
      return {
        ...base,
        path: child(e.pointer, key),
        at: "key",
        message: `unknown property ${quote(key)}${hint ? `; did you mean ${quote(hint)}?` : ""}`,
      };
    }
    case "false schema": {
      const key = e.pointer.split("/").pop() ?? "";
      return { ...base, at: "key", message: `property ${quote(key)} isn't allowed here` };
    }
    case "propertyNames": {
      const inner = all.find(
        (o) =>
          o.pointer === e.pointer &&
          o.keyword === "pattern" &&
          o.schemaPath.startsWith(`${e.schemaPath}/`),
      );
      return {
        ...base,
        path: child(e.pointer, String(p.propertyName)),
        at: "key",
        message: inner
          ? `invalid name: ${patternMessage(String(inner.params.pattern), p.propertyName)}`
          : `${quote(p.propertyName)} isn't a valid name here`,
      };
    }
    case "enum":
      return {
        ...base,
        message: `must be one of ${list(p.allowedValues as unknown[])}, not ${quote(value)}`,
      };
    case "const":
      return { ...base, message: `must be ${quote(p.allowedValue)}, not ${quote(value)}` };
    case "type": {
      const want = String(p.type)
        .split(",")
        .map((t) => TYPE_WORDS[t] ?? t)
        .join(" or ");
      return { ...base, message: `must be ${want}, not ${typeName(value)}` };
    }
    case "pattern":
      return { ...base, message: patternMessage(String(p.pattern), value) };
    case "format":
      return { ...base, message: `${quote(value)} isn't a valid ${p.format}` };
    case "minimum":
    case "maximum":
    case "exclusiveMinimum":
    case "exclusiveMaximum":
      return { ...base, message: `must be ${p.comparison} ${p.limit}, not ${quote(value)}` };
    case "minItems":
      return { ...base, message: `must have at least ${p.limit} item${p.limit === 1 ? "" : "s"}` };
    case "maxItems":
      return { ...base, message: `must have at most ${p.limit} item${p.limit === 1 ? "" : "s"}` };
    case "minLength":
      return {
        ...base,
        message:
          p.limit === 1 ? "must not be empty" : `must be at least ${p.limit} characters long`,
      };
    case "maxLength":
      return { ...base, message: `must be at most ${p.limit} characters long` };
    case "minProperties":
      return { ...base, message: "must not be empty" };
    case "uniqueItems":
      return {
        ...base,
        message: `items ${p.j} and ${p.i} are the same; each item must appear once`,
      };
    case "oneOf": {
      // Several branches "match" a value of the wrong type when they only list required keys.
      const typeError = all.some((o) => o.pointer === e.pointer && o.keyword === "type");
      if (Array.isArray(p.passingSchemas) && typeError) return undefined;
      const branches = schemaNodeAt(e.schemaPath);
      const choices = Array.isArray(branches) ? branches.map(describeRequired) : [];
      const named = choices.every((c) => c?.length === 1)
        ? (choices as string[][]).map((c) => c[0])
        : undefined;
      if (named && named.length > 0) {
        // `required` holds vacuously for a non-mapping, so the type error says it better.
        if (!isNode(value)) return undefined;
        return { ...base, message: `set exactly one of ${list(named)}` };
      }
      return {
        ...base,
        message: Array.isArray(p.passingSchemas)
          ? "matches more than one of the allowed forms; it must match exactly one"
          : "doesn't match any of the allowed forms (see the other errors here)",
      };
    }
    case "contains": {
      const node = schemaNodeAt(e.schemaPath);
      const required = describeRequired(node);
      const count =
        p.minContains === p.maxContains ? `exactly ${p.minContains}` : `at least ${p.minContains}`;
      return {
        ...base,
        message: required
          ? `must have ${count} entr${p.minContains === 1 ? "y" : "ies"} with ${list(required)}`
          : `must contain ${count} matching item${p.minContains === 1 ? "" : "s"}`,
      };
    }
    case "not": {
      const node = schemaNodeAt(e.schemaPath);
      const required = describeRequired(node);
      if (required) return { ...base, message: `can't set ${list(required)} together` };
      if (isNode(node) && "const" in node) {
        return { ...base, message: `must not be ${quote(node.const)} here` };
      }
      if (isNode(node) && Array.isArray(node.enum)) {
        return { ...base, message: `must not be ${quote(value)} here` };
      }
      const why = parentNodeOf(e.schemaPath)?.description;
      return {
        ...base,
        message: `isn't allowed here${typeof why === "string" ? `: ${firstSentence(why)}` : ""}`,
      };
    }
    default:
      return { ...base, message: e.message };
  }
}

/** The closest known name, if it is within `max` edits, so it is a likely typo. */
function suggest(key: string, names: readonly string[], max: number): string | undefined {
  let best: string | undefined;
  let bestDistance = max + 1;
  for (const name of names) {
    if (name === key) continue;
    const d = distance(key, name);
    if (d < bestDistance) {
      best = name;
      bestDistance = d;
    }
  }
  return best;
}

function distance(a: string, b: string): number {
  const row = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    let prev = row[0] as number;
    row[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const tmp = row[j] as number;
      row[j] = Math.min(
        (row[j] as number) + 1,
        (row[j - 1] as number) + 1,
        prev + (a[i - 1] === b[j - 1] ? 0 : 1),
      );
      prev = tmp;
    }
  }
  return row[b.length] as number;
}

export function toSchemaIssues(errors: readonly ValidationIssue[], doc: unknown): SchemaIssue[] {
  const out: SchemaIssue[] = [];
  for (const e of errors) {
    // A property name's own pattern error is reported by the `propertyNames` error that follows.
    if (e.schemaPath.includes("/propertyNames/")) continue;
    // `contains` tries its subschema on every item; the `contains` error itself says what's wrong.
    if (e.schemaPath.includes("/contains/")) continue;
    const issue = rewrite(e, doc, errors);
    if (issue) out.push(issue);
  }
  return out;
}
