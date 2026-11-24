/**
 * Builds CEL declarations from the things a factory definition already says about its data:
 * JSON Schemas (artifacts, the work item) and literal values (workflow params, runner config).
 *
 * The result is a `CelShape`, which can say `dyn` where the source leaves the type open.
 * `toDeclaration` turns a shape into the `CelDeclaration` the engine takes. The engine has no
 * `dyn` declaration yet, so an open field is left out, and the path is reported so a caller can
 * explain an "undefined field" error. See README, "Where declarations come from".
 */
import type { CelDeclaration, CelVariables } from "./env.ts";

export type CelShape =
  | "bool"
  | "string"
  | "int"
  | "double"
  | "dyn"
  | readonly [CelShape]
  | { readonly [field: string]: CelShape };

export type JsonSchemaNode = boolean | { readonly [keyword: string]: unknown };

/** A set of schemas, found by `$id`, so `$ref`s between files resolve. */
export interface SchemaDocument {
  readonly id: string;
  readonly schema: { readonly [keyword: string]: unknown };
}

const MAX_DEPTH = 16;

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

const isRecordShape = (s: CelShape): s is { readonly [field: string]: CelShape } =>
  typeof s === "object" && !Array.isArray(s);

const same = (a: CelShape, b: CelShape) => JSON.stringify(a) === JSON.stringify(b);

function pointerGet(root: unknown, fragment: string): unknown {
  if (fragment === "" || fragment === "/") return root;
  let node = root;
  for (const raw of fragment.replace(/^\//, "").split("/")) {
    const key = decodeURIComponent(raw).replaceAll("~1", "/").replaceAll("~0", "~");
    if (!isObject(node) && !Array.isArray(node)) return undefined;
    node = (node as Record<string, unknown>)[key];
  }
  return node;
}

/** Resolves `$ref` against `base`. Returns the node and the `$id` its own refs resolve against. */
function resolveRef(
  ref: string,
  base: string,
  docs: readonly SchemaDocument[],
): { node: unknown; base: string } | undefined {
  let url: URL;
  try {
    url = new URL(ref, base);
  } catch {
    return undefined;
  }
  const id = `${url.origin}${url.pathname}`;
  const doc = docs.find((d) => d.id === id);
  if (!doc) return undefined;
  const node = pointerGet(doc.schema, url.hash.replace(/^#/, ""));
  return node === undefined ? undefined : { node, base: id };
}

function scalarOf(value: unknown): CelShape {
  if (typeof value === "string") return "string";
  if (typeof value === "boolean") return "bool";
  if (typeof value === "bigint") return "int";
  if (typeof value === "number") return Number.isInteger(value) ? "int" : "double";
  return "dyn";
}

/**
 * The CEL shape of the values a JSON Schema allows.
 *
 * | JSON Schema | CEL |
 * | --- | --- |
 * | `string` (any pattern, format or enum of strings) | `string` |
 * | `integer` | `int` |
 * | `number` | `double` |
 * | `boolean` | `bool` |
 * | `array` with `items` | `list(<items>)` |
 * | `object` with `properties` | a record of those properties |
 * | `const` / `enum` | the type of the values, when they share one |
 * | `allOf` | the records merged |
 * | `oneOf` / `anyOf` | the branches' type when they all agree |
 * | `{}`, `true`, an object with no `properties`, mixed types | `dyn` (open) |
 */
export function fromJsonSchema(
  schema: JsonSchemaNode,
  options: { base?: string; schemas?: readonly SchemaDocument[] } = {},
): CelShape {
  const docs = options.schemas ?? [];
  const visit = (node: unknown, base: string, depth: number): CelShape => {
    if (depth > MAX_DEPTH || !isObject(node)) return "dyn";
    if (typeof node.$ref === "string") {
      const target = resolveRef(node.$ref, base, docs);
      return target ? visit(target.node, target.base, depth + 1) : "dyn";
    }
    if ("const" in node) return scalarOf(node.const);
    if (Array.isArray(node.enum)) {
      const shapes = node.enum.map(scalarOf);
      return unifyAll(shapes);
    }
    for (const key of ["oneOf", "anyOf"] as const) {
      const branches = node[key];
      if (Array.isArray(branches) && node.type === undefined && node.properties === undefined) {
        const shapes = branches.map((b) => visit(b, base, depth + 1));
        const first = shapes[0];
        return first !== undefined && shapes.every((s) => same(s, first)) ? first : "dyn";
      }
    }
    let type = node.type;
    if (Array.isArray(type)) {
      const nonNull = type.filter((t) => t !== "null");
      if (nonNull.length === 2 && nonNull.includes("integer") && nonNull.includes("number")) {
        type = "number";
      } else {
        type = nonNull.length === 1 ? nonNull[0] : undefined;
        if (type === undefined) return "dyn";
      }
    }
    if (type === undefined && (isObject(node.properties) || Array.isArray(node.allOf))) {
      type = "object";
    }
    switch (type) {
      case "string":
        return "string";
      case "integer":
        return "int";
      case "number":
        return "double";
      case "boolean":
        return "bool";
      case "array":
        return [node.items === undefined ? "dyn" : visit(node.items, base, depth + 1)];
      case "object": {
        const fields: Record<string, CelShape> = {};
        let declared = false;
        for (const part of Array.isArray(node.allOf) ? node.allOf : []) {
          const shape = visit(part, base, depth + 1);
          if (isRecordShape(shape)) {
            Object.assign(fields, shape);
            declared = true;
          }
        }
        if (isObject(node.properties)) {
          declared = true;
          for (const [name, sub] of Object.entries(node.properties)) {
            fields[name] = visit(sub, base, depth + 1);
          }
        }
        // A map with free keys can't be a record, and the engine has no map declarations yet.
        return declared ? fields : "dyn";
      }
      default:
        return "dyn";
    }
  };
  return visit(schema, options.base ?? "https://schemas.invalid/inline.schema.json", 0);
}

/**
 * The CEL shape of a literal value. A `bigint` is an `int` and a `number` is a `double`, the way
 * `evaluate` returns them. Callers that read YAML turn integer literals (`5`) into `bigint` and
 * keep decimal ones (`5.0`, `0.03`) as `number`, so the type follows how the value is written.
 * A list's items are unified: records merge their fields, and `int` widens to `double`.
 */
export function fromValue(value: unknown): CelShape {
  if (typeof value === "string") return "string";
  if (typeof value === "boolean") return "bool";
  if (typeof value === "bigint") return "int";
  if (typeof value === "number") return "double";
  if (Array.isArray(value)) return [value.length === 0 ? "dyn" : unifyAll(value.map(fromValue))];
  if (isObject(value)) {
    const fields: Record<string, CelShape> = {};
    for (const [k, v] of Object.entries(value)) fields[k] = fromValue(v);
    return fields;
  }
  return "dyn";
}

/** The shape that holds values of either shape: records gain fields, numbers widen. */
export function unify(a: CelShape, b: CelShape): CelShape {
  if (same(a, b)) return a;
  if ((a === "int" && b === "double") || (a === "double" && b === "int")) return "double";
  if (Array.isArray(a) && Array.isArray(b)) return [unify(a[0], b[0])];
  if (isRecordShape(a) && isRecordShape(b)) {
    const out: Record<string, CelShape> = { ...a };
    for (const [k, v] of Object.entries(b)) out[k] = k in out ? unify(out[k] as CelShape, v) : v;
    return out;
  }
  return "dyn";
}

function unifyAll(shapes: readonly CelShape[]): CelShape {
  const [first, ...rest] = shapes;
  return first === undefined ? "dyn" : rest.reduce(unify, first);
}

/**
 * The shape every one of the given shapes satisfies: only the fields they all have, with types
 * they agree on. Used when one expression runs against several objects, such as a gate used by
 * stages on different runners.
 */
export function intersect(a: CelShape, b: CelShape): CelShape {
  if (same(a, b)) return a;
  if (Array.isArray(a) && Array.isArray(b)) return [intersect(a[0], b[0])];
  if (isRecordShape(a) && isRecordShape(b)) {
    const out: Record<string, CelShape> = {};
    for (const [k, v] of Object.entries(a)) {
      const other = b[k];
      if (other !== undefined) out[k] = intersect(v, other);
    }
    return out;
  }
  return "dyn";
}

export interface Declared {
  /** Undefined when the whole shape is open. */
  readonly declaration: CelDeclaration | undefined;
  /** Dotted paths, from the given root name, whose type is open (`dyn`) and was left out. */
  readonly open: readonly string[];
}

/**
 * Turns a shape into an engine declaration. The engine has no `dyn` yet, so open fields are
 * dropped (an expression that reads one fails with "undefined field") and listed in `open`.
 */
export function toDeclaration(shape: CelShape, root: string): Declared {
  const open: string[] = [];
  const go = (s: CelShape, path: string): CelDeclaration | undefined => {
    if (s === "dyn") {
      open.push(path);
      return undefined;
    }
    if (typeof s === "string") return s;
    if (Array.isArray(s)) {
      const item = go(s[0], `${path}[]`);
      return item === undefined ? undefined : [item];
    }
    const fields: Record<string, CelDeclaration> = {};
    for (const [k, v] of Object.entries(s)) {
      const d = go(v, `${path}.${k}`);
      if (d !== undefined) fields[k] = d;
    }
    return fields;
  };
  return { declaration: go(shape, root), open };
}

/** Turns a map of shapes into engine variables, collecting every open path. */
export function toVariables(shapes: { readonly [name: string]: CelShape }): {
  variables: CelVariables;
  open: string[];
} {
  const variables: Record<string, CelDeclaration> = {};
  const open: string[] = [];
  for (const [name, shape] of Object.entries(shapes)) {
    const d = toDeclaration(shape, name);
    open.push(...d.open);
    if (d.declaration !== undefined) variables[name] = d.declaration;
  }
  return { variables, open };
}
