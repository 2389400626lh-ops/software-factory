/**
 * Bounds that hold for dynamic data and recursive schemas too (P1-R1b CEL-01, CEL-02).
 */
import { describe, expect, it } from "vitest";
import {
  type CelVariables,
  compile,
  evaluate,
  fromJsonSchema,
  toDeclaration,
} from "../src/index.ts";

function outcome(expression: string, variables: CelVariables, bindings: Record<string, unknown>) {
  const compiled = compile(expression, { variables, expect: "any" });
  if (!compiled.ok) throw new Error(compiled.errors[0]?.message);
  const result = evaluate(compiled.program, bindings);
  return result.ok ? "ok" : result.error.code;
}

describe("the cost limit on dynamic operands (CEL-01)", () => {
  const big = "x".repeat(60_000);
  const dyn: CelVariables = { p: ["map", "dyn"] };

  it("charges each kind of size-dependent call like its typed form", () => {
    // Each pair: the typed expression and its dyn twin; both over the limit, or both under it.
    const pairs: [string, string, CelVariables, Record<string, unknown>][] = [
      ["size(s + s)", "size(p.s + p.s)", { s: "string" }, { s: big }],
      ["s < s + 'y'", "p.s < p.s + 'y'", { s: "string" }, { s: big }],
      ["'x' + s >= s", "'x' + p.s >= p.s", { s: "string" }, { s: big }],
    ];
    for (const [typed, dynamic, variables, values] of pairs) {
      const expected = outcome(typed, variables, values);
      expect(expected, typed).toBe("cost_limit");
      expect(outcome(dynamic, dyn, { p: values }), dynamic).toBe(expected);
    }
  });

  it("small dynamic values stay well under the limit", () => {
    expect(outcome("p.a + p.b == 'xy'", dyn, { p: { a: "x", b: "y" } })).toBe("ok");
    expect(outcome("p.n + p.n == 4", dyn, { p: { n: 2 } })).toBe("ok");
    expect(outcome("'b' in p.l", dyn, { p: { l: ["a", "b"] } })).toBe("ok");
    expect(outcome("size(p.l + p.l) == 4", dyn, { p: { l: ["a", "b"] } })).toBe("ok");
  });

  it("a chain of dynamic concatenations cannot build a large string under the limit", () => {
    const terms = Array.from({ length: 60 }, () => "p.s").join(" + ");
    expect(outcome(`size(${terms}) > 0`, dyn, { p: { s: "x".repeat(2_000) } })).toBe("cost_limit");
  });
});

describe("recursive schemas (CEL-02)", () => {
  const id = "https://schemas.example/tree.schema.json";
  const tree = (links: number) => {
    const properties: Record<string, unknown> = { name: { type: "string" } };
    for (let i = 0; i < links; i++) properties[`l${i}`] = { $ref: "#" };
    return { $id: id, type: "object", additionalProperties: false, properties };
  };

  it("stays small however many links a node has", () => {
    for (const links of [1, 4, 6, 10]) {
      const schema = tree(links);
      const shape = fromJsonSchema(schema, { base: id, schemas: [{ id, schema }] });
      expect(JSON.stringify(shape).length, `${links} links`).toBeLessThan(64 * 1024);
      expect(
        compile("node.name == 'root'", { variables: { node: shape } }),
        `${links}`,
      ).toMatchObject({
        ok: true,
      });
    }
  });

  it("types two levels of recursion, then reads the rest as dyn", () => {
    const schema = tree(2);
    const node = fromJsonSchema(schema, { base: id, schemas: [{ id, schema }] });
    const check = (expression: string) => compile(expression, { variables: { node } }).ok;
    expect(check("node.l0.l1.name == 'x'")).toBe(true);
    // Still typed at depth 2: a wrong operand type and an unknown field are compile errors.
    expect(check("node.l0.l1.name == 1")).toBe(false);
    expect(check("node.l0.l1.nope == 'x'")).toBe(false);
    // Past it the value is dyn: any field reads, and its type is checked at run time.
    expect(check("node.l0.l1.l0.name == 'x'")).toBe(true);
    expect(check("node.l0.l1.l0.name == 1")).toBe(true);
    expect(toDeclaration(node, "node").open).toContain("node.l0.l1.l0");
    expect(check("node.l0.l1.l0.l1.l0.name == 'x'")).toBe(true);
  });

  it("bounds mutual recursion across documents the same way", () => {
    const a = "https://schemas.example/a.schema.json";
    const b = "https://schemas.example/b.schema.json";
    const schemas = [
      {
        id: a,
        schema: {
          $id: a,
          type: "object",
          properties: {
            name: { type: "string" },
            x: { $ref: "b.schema.json" },
            y: { $ref: "b.schema.json" },
          },
          additionalProperties: false,
        },
      },
      {
        id: b,
        schema: {
          $id: b,
          type: "object",
          properties: {
            n: { type: "integer" },
            x: { $ref: "a.schema.json" },
            y: { $ref: "a.schema.json" },
          },
          additionalProperties: false,
        },
      },
    ];
    const shape = fromJsonSchema(schemas[0]?.schema ?? {}, { base: a, schemas });
    expect(JSON.stringify(shape).length).toBeLessThan(64 * 1024);
    expect(compile("v.x.n == 1 && v.x.x.name == 'a'", { variables: { v: shape } })).toMatchObject({
      ok: true,
    });
  });

  it("caps a wide schema that shares definitions without recursion", () => {
    // Eight levels, each with eight references to the next: 8^8 copies if fully expanded.
    const defs: Record<string, unknown> = { l8: { type: "string" } };
    for (let level = 7; level >= 0; level--) {
      const properties: Record<string, unknown> = {};
      for (let i = 0; i < 8; i++) properties[`f${i}`] = { $ref: `#/$defs/l${level + 1}` };
      defs[`l${level}`] = { type: "object", properties, additionalProperties: false };
    }
    const schema = { $id: id, $defs: defs, $ref: "#/$defs/l0" };
    const shape = fromJsonSchema(schema, { base: id, schemas: [{ id, schema }] });
    expect(JSON.stringify(shape).length).toBeLessThan(256 * 1024);
    expect(compile("v.f0.f0.f0 != null", { variables: { v: shape } }).ok).toBe(true);
  });
});
