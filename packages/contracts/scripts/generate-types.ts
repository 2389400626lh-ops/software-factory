/**
 * Generates TypeScript types from the v1beta1 JSON Schemas.
 *
 * It is a small generator for the subset of JSON Schema 2020-12 our schemas use,
 * not a general one. In exchange the output has one named type per `$defs`
 * entry, imports between files instead of copies, and real discriminated unions.
 *
 * How schema constructs map to types:
 * - A root schema with a `title`, and every `$defs` entry, becomes a named type.
 * - `$ref` becomes a reference to that named type.
 * - `allOf` becomes an intersection.
 * - Tagged unions: `allOf` members of the form `{ if, then: { $ref } }` become a
 *   union of the referenced types. So does a schema-level `if`/`then`/`else`
 *   whose branches are both `$ref`s.
 * - `oneOf`/`anyOf` become a union of their typed members. Members that only
 *   constrain (`required`, `not`, ...) are ignored, as are `if`/`then` whose
 *   `then` is not a `$ref`: they narrow validation, not the type.
 * - `x-ts-type` gives the type verbatim, for strings a `pattern` describes.
 */

import type { SchemaEntry } from "../src/schemas.ts";

export interface GeneratedFile {
  /** File name inside `src/generated/`. */
  readonly name: string;
  readonly content: string;
}

type Schema = { readonly [keyword: string]: unknown };

type Node =
  | { readonly kind: "raw"; readonly text: string }
  | { readonly kind: "union"; readonly members: readonly Node[] }
  | { readonly kind: "inter"; readonly members: readonly Node[] }
  | { readonly kind: "array"; readonly item: Node }
  | {
      readonly kind: "object";
      readonly props: readonly Prop[];
      readonly index?: Node;
    };

interface Prop {
  readonly key: string;
  readonly optional: boolean;
  readonly type: Node;
  readonly doc?: string;
}

interface Named {
  readonly typeName: string;
  /** Import specifier relative to `src/generated/`, without `./`. */
  readonly module: string;
  readonly schema: Schema;
  /** `$id` of the document the schema sits in, for resolving its own `$ref`s. */
  readonly base: string;
  /** JSON Pointer of the schema inside that document. `""` is the root. */
  readonly pointer: string;
}

/**
 * Types that already exist by hand. A `$ref` to one of these schemas imports the
 * hand-written type, so generated events are `EventEnvelope`s, not look-alikes.
 */
const HAND_WRITTEN: Readonly<Record<string, string>> = {
  "event-envelope.schema.json#": "EventEnvelope",
  "event-envelope.schema.json#/$defs/NodeId": "NodeId",
  "event-envelope.schema.json#/$defs/EventId": "EventId",
  "event-envelope.schema.json#/$defs/Actor": "Actor",
};
const HAND_WRITTEN_MODULE = "../envelope";
/** Generated for the drift and compatibility tests only; not re-exported. */
const NOT_IN_BARREL: ReadonlySet<string> = new Set(["event-envelope"]);

const TYPING_KEYWORDS = [
  "type",
  "$ref",
  "enum",
  "const",
  "x-ts-type",
  "allOf",
  "oneOf",
  "anyOf",
  "if",
] as const;

const raw = (text: string): Node => ({ kind: "raw", text });
const isSchema = (value: unknown): value is Schema =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const isTyped = (schema: unknown): boolean =>
  typeof schema === "boolean" || (isSchema(schema) && TYPING_KEYWORDS.some((key) => key in schema));
const pureRef = (schema: unknown): string | undefined =>
  isSchema(schema) && typeof schema.$ref === "string" && Object.keys(schema).length === 1
    ? schema.$ref
    : undefined;
const literal = (value: unknown): string => JSON.stringify(value);
const propertyKey = (key: string): string =>
  /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(key) ? key : JSON.stringify(key);

function union(members: readonly Node[]): Node | undefined {
  const flat = members.flatMap((m) => (m.kind === "union" ? m.members : [m]));
  if (flat.length === 0) {
    return undefined;
  }
  return flat.length === 1 ? flat[0] : { kind: "union", members: flat };
}

function intersection(members: readonly Node[]): Node {
  const flat = members.flatMap((m) => (m.kind === "inter" ? m.members : [m]));
  if (flat.length === 0) {
    return raw("unknown");
  }
  return flat.length === 1 ? (flat[0] as Node) : { kind: "inter", members: flat };
}

/** One output file: knows how to resolve `$ref`s and collects the imports they need. */
class Module {
  readonly imports = new Map<string, Set<string>>();
  readonly name: string;
  private readonly registry: ReadonlyMap<string, Named>;

  constructor(name: string, registry: ReadonlyMap<string, Named>) {
    this.name = name;
    this.registry = registry;
  }

  lookup(ref: string, base: string): Named {
    const url = new URL(ref, base);
    const key = `${url.origin}${url.pathname}#${decodeURIComponent(url.hash.slice(1))}`;
    const named = this.registry.get(key);
    if (!named) {
      throw new Error(`${this.name}: $ref ${JSON.stringify(ref)} does not point at a named schema`);
    }
    return named;
  }

  /** The type name for a `$ref`, recording the import it needs. */
  reference(ref: string, base: string): string {
    const named = this.lookup(ref, base);
    if (named.module !== this.name) {
      let names = this.imports.get(named.module);
      if (!names) {
        names = new Set();
        this.imports.set(named.module, names);
      }
      names.add(named.typeName);
    }
    return named.typeName;
  }
}

/** The named type among `schema`'s `allOf` refs that declares property `key`. */
function declaringType(schema: Schema, key: string, base: string, mod: Module): string | undefined {
  for (const member of Array.isArray(schema.allOf) ? schema.allOf : []) {
    const ref = pureRef(member);
    if (!ref) {
      continue;
    }
    const named = mod.lookup(ref, base);
    if (isSchema(named.schema.properties) && key in named.schema.properties) {
      return mod.reference(ref, base);
    }
    const inherited = declaringType(named.schema, key, named.base, mod);
    if (inherited) {
      mod.reference(ref, base);
      return inherited;
    }
  }
  return undefined;
}

function objectNode(schema: Schema, base: string, mod: Module): Node {
  const properties = isSchema(schema.properties) ? schema.properties : {};
  const required = new Set(Array.isArray(schema.required) ? (schema.required as string[]) : []);
  const props: Prop[] = [];
  for (const [key, value] of Object.entries(properties)) {
    const doc = isSchema(value) && typeof value.description === "string" ? value.description : "";
    props.push({
      key,
      optional: !required.has(key),
      type: toNode(value, base, mod),
      ...(doc ? { doc } : {}),
    });
  }
  const additional = schema.additionalProperties;
  const patterns = isSchema(schema.patternProperties)
    ? Object.values(schema.patternProperties)
    : [];
  let index: Node | undefined;
  if (props.length > 0) {
    if (additional === true || isSchema(additional) || patterns.length > 0) {
      index = raw("unknown");
    }
  } else if (isSchema(additional) || patterns.length > 0) {
    index = union([
      ...(isSchema(additional) ? [toNode(additional, base, mod)] : []),
      ...patterns.map((p) => toNode(p, base, mod)),
    ]);
  } else if (additional !== false) {
    index = raw("unknown");
  }
  return { kind: "object", props, ...(index ? { index } : {}) };
}

function baseNode(schema: Schema, base: string, mod: Module): Node | undefined {
  const type = schema.type;
  if (Array.isArray(type)) {
    return union(type.map((t) => baseNode({ ...schema, type: t }, base, mod) ?? raw("unknown")));
  }
  switch (type) {
    case "string":
      return raw("string");
    case "integer":
    case "number":
      return raw("number");
    case "boolean":
      return raw("boolean");
    case "null":
      return raw("null");
    case "array":
      return {
        kind: "array",
        item: "items" in schema ? toNode(schema.items, base, mod) : raw("unknown"),
      };
    case "object":
      return objectNode(schema, base, mod);
    default:
      return "properties" in schema ? objectNode(schema, base, mod) : undefined;
  }
}

function toNode(schema: unknown, base: string, mod: Module): Node {
  if (schema === true) {
    return raw("unknown");
  }
  if (schema === false) {
    return raw("never");
  }
  if (!isSchema(schema)) {
    throw new Error(`${mod.name}: expected a schema, got ${JSON.stringify(schema)}`);
  }
  if (typeof schema["x-ts-type"] === "string") {
    return raw(schema["x-ts-type"]);
  }
  if ("const" in schema) {
    return raw(literal(schema.const));
  }
  if (Array.isArray(schema.enum)) {
    return union(schema.enum.map((value) => raw(literal(value)))) ?? raw("never");
  }

  const parts: Node[] = [];
  if (typeof schema.$ref === "string") {
    parts.push(raw(mod.reference(schema.$ref, base)));
  }

  // Tagged-union branches, and the property names that select them.
  const branches: Node[] = [];
  const tagKeys = new Set<string>();
  const conditionals = [schema, ...(Array.isArray(schema.allOf) ? schema.allOf : [])].filter(
    (member): member is Schema => isSchema(member) && "if" in member,
  );
  for (const member of conditionals) {
    const refs = [pureRef(member.then), pureRef(member.else)].filter((ref) => ref !== undefined);
    if (refs.length === 0) {
      continue;
    }
    branches.push(...refs.map((ref) => raw(mod.reference(ref, base))));
    if (isSchema(member.if) && isSchema(member.if.properties)) {
      for (const key of Object.keys(member.if.properties)) {
        tagKeys.add(key);
      }
    }
  }

  const ownKeys = isSchema(schema.properties) ? Object.keys(schema.properties) : [];
  const ownIsOnlyTags = branches.length > 0 && ownKeys.every((key) => tagKeys.has(key));
  const own = ownIsOnlyTags ? undefined : baseNode(schema, base, mod);

  for (const member of Array.isArray(schema.allOf) ? schema.allOf : []) {
    if (isSchema(member) && "if" in member) {
      continue;
    }
    parts.push(toNode(member, base, mod));
  }
  const bare = own?.kind === "object" && own.props.length === 0 && own.index?.kind === "raw";
  const hasOtherParts = parts.length > 0 || branches.length > 0;
  if (own && !(bare && hasOtherParts && !("additionalProperties" in schema))) {
    parts.push(own);
  }

  // Properties an allOf base declares and this schema makes required.
  if (!ownIsOnlyTags && Array.isArray(schema.required)) {
    const byType = new Map<string, string[]>();
    for (const key of schema.required as string[]) {
      if (ownKeys.includes(key)) {
        continue;
      }
      const owner = declaringType(schema, key, base, mod);
      if (owner) {
        byType.set(owner, [...(byType.get(owner) ?? []), key]);
      }
    }
    for (const [owner, keys] of byType) {
      parts.push(raw(`Required<Pick<${owner}, ${keys.map(literal).join(" | ")}>>`));
    }
  }

  const tagged = union(branches);
  if (tagged) {
    parts.push(tagged);
  }
  for (const keyword of ["oneOf", "anyOf"] as const) {
    const members = Array.isArray(schema[keyword]) ? schema[keyword].filter(isTyped) : [];
    const alternatives = union(members.map((member) => toNode(member, base, mod)));
    if (alternatives) {
      parts.push(alternatives);
    }
  }
  return intersection(parts);
}

function docComment(text: string, indent: string): string {
  const safe = text.replaceAll("*/", "*\\/");
  const lines = wrap(safe, 96 - indent.length);
  if (lines.length === 1) {
    return `${indent}/** ${lines[0]} */\n`;
  }
  return `${indent}/**\n${lines.map((line) => `${indent} * ${line}`).join("\n")}\n${indent} */\n`;
}

function wrap(text: string, width: number): string[] {
  const lines: string[] = [];
  let line = "";
  for (const word of text.split(/\s+/)) {
    if (line && line.length + 1 + word.length > width) {
      lines.push(line);
      line = word;
    } else {
      line = line ? `${line} ${word}` : word;
    }
  }
  if (line) {
    lines.push(line);
  }
  return lines;
}

const isSimple = (text: string): boolean => /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(text);

function print(node: Node, indent: string): string {
  switch (node.kind) {
    case "raw":
      return node.text;
    case "array": {
      const item = print(node.item, indent);
      return isSimple(item) ? `${item}[]` : `Array<${item}>`;
    }
    case "union": {
      const members = node.members.map((m) => print(m, `${indent}  `));
      const inline = members.join(" | ");
      if (!inline.includes("\n") && indent.length + inline.length <= 80) {
        return inline;
      }
      return members.map((m) => `\n${indent}  | ${m}`).join("");
    }
    case "inter":
      return node.members
        .map((m) => {
          const text = print(m, indent);
          return m.kind === "union"
            ? `(${text}${text.startsWith("\n") ? `\n${indent}` : ""})`
            : text;
        })
        .join(" & ");
    case "object": {
      if (node.props.length === 0) {
        return node.index ? `{ [key: string]: ${print(node.index, indent)} }` : "{}";
      }
      const inner = `${indent}  `;
      const lines = node.props.map((prop) => {
        const value = print(prop.type, inner);
        const label = propertyKey(prop.key) + (prop.optional ? "?" : "");
        return `${prop.doc ? docComment(prop.doc, inner) : ""}${inner}${label}:${value.startsWith("\n") ? "" : " "}${value};\n`;
      });
      if (node.index) {
        lines.push(`${inner}[key: string]: ${print(node.index, inner)};\n`);
      }
      return `{\n${lines.join("")}${indent}}`;
    }
  }
}

function namedSchemas(entry: SchemaEntry): Named[] {
  const named: Named[] = [];
  const schema = entry.schema as Schema;
  if (isTyped(schema)) {
    if (typeof schema.title !== "string" || !isSimple(schema.title)) {
      throw new Error(`${entry.name}: a typed root schema needs a title that is a type name`);
    }
    named.push({ typeName: schema.title, module: entry.name, schema, base: entry.id, pointer: "" });
  }
  for (const [key, value] of Object.entries(isSchema(schema.$defs) ? schema.$defs : {})) {
    if (!isSimple(key) || !isSchema(value)) {
      throw new Error(`${entry.name}: $defs/${key} must be an object schema named like a type`);
    }
    named.push({
      typeName: key,
      module: entry.name,
      schema: value,
      base: entry.id,
      pointer: `/$defs/${key}`,
    });
  }
  return named;
}

/** Renders every generated file from the given schemas. Pure: touches no files. */
export function generateTypes(schemas: readonly SchemaEntry[]): GeneratedFile[] {
  // `$ref` target → the type to use. `own` is what each schema file generates;
  // `handWritten` replaces some of those for every other file.
  const own = new Map<string, Named>();
  const handWritten = new Map<string, Named>();
  for (const entry of schemas) {
    for (const named of namedSchemas(entry)) {
      const key = `${entry.id}#${named.pointer}`;
      own.set(key, named);
      const typeName = HAND_WRITTEN[`${entry.name}.schema.json#${named.pointer}`];
      if (typeName) {
        handWritten.set(key, { ...named, typeName, module: HAND_WRITTEN_MODULE });
      }
    }
  }

  const exported = new Map<string, string>();
  const files: GeneratedFile[] = [];
  const barrel: string[] = [];
  for (const entry of schemas) {
    const registry = NOT_IN_BARREL.has(entry.name) ? own : new Map([...own, ...handWritten]);
    const mod = new Module(entry.name, registry);
    const declarations: string[] = [];
    for (const named of namedSchemas(entry)) {
      if (!NOT_IN_BARREL.has(entry.name)) {
        const clash = exported.get(named.typeName);
        if (clash) {
          throw new Error(`type ${named.typeName} is defined in both ${clash} and ${entry.name}`);
        }
        exported.set(named.typeName, entry.name);
      }
      const description = named.schema.description;
      const body = print(toNode(named.schema, entry.id, mod), "");
      declarations.push(
        `${typeof description === "string" ? docComment(description, "") : ""}export type ${named.typeName} =${
          body.startsWith("\n") ? "" : " "
        }${body};\n`,
      );
    }
    if (declarations.length === 0) {
      continue;
    }
    const imports = [...mod.imports.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([module, names]) => {
        const from = module.startsWith("../") ? `${module}.ts` : `./${module}.ts`;
        const sorted = [...names].sort();
        const inline = `import type { ${sorted.join(", ")} } from "${from}";\n`;
        return inline.length <= 101
          ? inline
          : `import type {\n${sorted.map((name) => `  ${name},\n`).join("")}} from "${from}";\n`;
      });
    files.push({
      name: `${entry.name}.ts`,
      content: [
        `// Generated by \`bun run gen\` from schemas/v1beta1/${entry.name}.schema.json. Do not edit.\n`,
        ...(imports.length > 0 ? ["\n", ...imports] : []),
        ...declarations.map((declaration) => `\n${declaration}`),
      ].join(""),
    });
    if (!NOT_IN_BARREL.has(entry.name)) {
      barrel.push(`export type * from "./${entry.name}.ts";\n`);
    }
  }
  files.push({
    name: "index.ts",
    content: `// Generated by \`bun run gen\` from schemas/v1beta1/. Do not edit.\n\n${barrel.sort().join("")}`,
  });
  return files.sort((a, b) => a.name.localeCompare(b.name));
}
