import { loadSchemas } from "@agentrail/contracts";
import { describe, expect, it } from "vitest";
import { FIELDS } from "../src/checks/cel.ts";

type Node = { [k: string]: unknown };
const isNode = (v: unknown): v is Node => typeof v === "object" && v !== null && !Array.isArray(v);

/**
 * Every property the schemas mark as a whole CEL expression (`$ref` to common's `Cel`, or
 * `format: "cel"`), as "<$defs name>.<property path>", such as "WaitStage.event.when".
 */
function celProperties(): Set<string> {
  const out = new Set<string>();
  const isCel = (n: Node) =>
    n.format === "cel" || (typeof n.$ref === "string" && /#\/\$defs\/Cel$/.test(n.$ref));
  const walk = (node: unknown, def: string, path: string[]) => {
    if (!isNode(node)) return;
    if (isNode(node.properties)) {
      for (const [name, sub] of Object.entries(node.properties)) {
        if (isNode(sub) && isCel(sub)) out.add([def, ...path, name].join("."));
        walk(sub, def, [...path, name]);
      }
    }
    for (const key of ["allOf", "oneOf", "anyOf"]) {
      const list = node[key];
      if (Array.isArray(list)) for (const n of list) walk(n, def, path);
    }
    for (const key of ["items", "then", "else", "additionalProperties"]) walk(node[key], def, path);
  };
  for (const { schema } of loadSchemas()) {
    const defs = (schema as Node).$defs;
    if (!isNode(defs)) continue;
    for (const [name, def] of Object.entries(defs)) {
      if (name === "Cel") continue;
      walk(def, name, []);
    }
  }
  return out;
}

describe("CEL fields", () => {
  it("cover every property the v1beta1 schemas mark as CEL", () => {
    const covered = new Set(FIELDS.flatMap((f) => f.schema));
    const inSchemas = celProperties();
    expect(inSchemas.size).toBeGreaterThan(10);
    expect([...inSchemas].filter((p) => !covered.has(p)).sort()).toEqual([]);
    // And no row claims a property the schemas don't have.
    expect([...covered].filter((p) => !inSchemas.has(p)).sort()).toEqual([]);
  });
});
