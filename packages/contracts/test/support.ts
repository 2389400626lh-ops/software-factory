/** Shared helpers for the schema tests. Not a test file. */

import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { parseAllDocuments } from "yaml";
import { loadSchemas } from "../src/index.ts";

export const repoRoot = fileURLToPath(new URL("../../../", import.meta.url));
export const schemaDir = join(repoRoot, "schemas/v1beta1");
export const examplesDir = join(repoRoot, "examples");
export const invalidDir = join(schemaDir, "fixtures/invalid");
export const generatedDir = fileURLToPath(new URL("../src/generated/", import.meta.url));

export type Json = { readonly [key: string]: unknown };

export const isObject = (value: unknown): value is Json =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** Files under `dir` with the given extension, as sorted paths relative to `dir`. */
export function listFiles(dir: string, extension: string): string[] {
  const walk = (current: string): string[] =>
    readdirSync(current).flatMap((name) => {
      const path = join(current, name);
      if (statSync(path).isDirectory()) {
        return walk(path);
      }
      return path.endsWith(extension) ? [relative(dir, path)] : [];
    });
  return walk(dir).sort();
}

export const readText = (path: string): string => readFileSync(path, "utf8");

/** Every YAML document in a file. Throws on a YAML syntax error. */
export function readYaml(path: string): unknown[] {
  return parseAllDocuments(readText(path)).map((document) => {
    if (document.errors.length > 0) {
      throw new Error(`${path}: ${document.errors[0]?.message}`);
    }
    return document.toJS() as unknown;
  });
}

/** Calls `visit` for every object inside a JSON value, depth first. */
export function walk(
  value: unknown,
  visit: (node: Json, pointer: string) => void,
  pointer = "",
): void {
  if (Array.isArray(value)) {
    value.forEach((item, index) => {
      walk(item, visit, `${pointer}/${index}`);
    });
  } else if (isObject(value)) {
    visit(value, pointer);
    for (const [key, child] of Object.entries(value)) {
      walk(child, visit, `${pointer}/${key}`);
    }
  }
}

/** Resolves an RFC 6901 pointer inside a JSON value. */
export function resolvePointer(root: unknown, pointer: string): unknown {
  let current = root;
  for (const token of pointer.split("/").slice(1)) {
    const key = token.replaceAll("~1", "/").replaceAll("~0", "~");
    if (!isObject(current) && !Array.isArray(current)) {
      return undefined;
    }
    current = (current as Record<string, unknown>)[key];
  }
  return current;
}

/** The values of an `enum` definition, e.g. `schemaEnum("stage", "StageKind")`. */
export function schemaEnum(file: string, definition: string): unknown[] {
  const schema = loadSchemas().find((entry) => entry.name === file)?.schema;
  const found = isObject(schema?.$defs) ? schema.$defs[definition] : undefined;
  if (!isObject(found) || !Array.isArray(found.enum)) {
    throw new Error(`${file}.schema.json has no enum at $defs/${definition}`);
  }
  return found.enum;
}
