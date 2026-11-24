import { describe, expect, it } from "vitest";
import {
  checkExpression,
  fromJsonSchema,
  fromValue,
  intersect,
  toDeclaration,
  toVariables,
  unify,
} from "../src/index.ts";

describe("JSON Schema to CEL", () => {
  it("maps scalar types, enums and consts", () => {
    expect(fromJsonSchema({ type: "string", pattern: "^a" })).toBe("string");
    expect(fromJsonSchema({ type: "integer" })).toBe("int");
    expect(fromJsonSchema({ type: "number" })).toBe("double");
    expect(fromJsonSchema({ type: "boolean" })).toBe("bool");
    expect(fromJsonSchema({ enum: ["low", "medium", "high"] })).toBe("string");
    expect(fromJsonSchema({ const: 3 })).toBe("int");
    expect(fromJsonSchema({ type: ["integer", "number"] })).toBe("double");
    expect(fromJsonSchema({ type: ["string", "null"] })).toBe("string");
  });

  it("maps lists and records, merging allOf", () => {
    expect(
      fromJsonSchema({
        type: "object",
        allOf: [{ properties: { id: { type: "string" } } }],
        properties: { tags: { type: "array", items: { type: "string" } } },
      }),
    ).toEqual({ id: "string", tags: ["string"] });
  });

  it("follows $ref across schema files", () => {
    const schemas = [
      {
        id: "https://x.test/common.schema.json",
        schema: { $defs: { Tier: { type: "string", enum: ["low", "high"] } } },
      },
    ];
    const shape = fromJsonSchema(
      { type: "object", properties: { tier: { $ref: "common.schema.json#/$defs/Tier" } } },
      { base: "https://x.test/work.schema.json", schemas },
    );
    expect(shape).toEqual({ tier: "string" });
  });

  it("is dyn where the schema is open", () => {
    expect(fromJsonSchema({})).toBe("dyn");
    expect(fromJsonSchema(true)).toBe("dyn");
    expect(fromJsonSchema({ type: "object" })).toBe("dyn");
    expect(fromJsonSchema({ type: "object", additionalProperties: { type: "string" } })).toBe(
      "dyn",
    );
    expect(fromJsonSchema({ type: "array" })).toEqual(["dyn"]);
    expect(fromJsonSchema({ oneOf: [{ type: "string" }, { type: "integer" }] })).toBe("dyn");
    expect(fromJsonSchema({ oneOf: [{ type: "string" }, { type: "string", minLength: 1 }] })).toBe(
      "string",
    );
    expect(fromJsonSchema({ $ref: "#/nowhere" })).toBe("dyn");
  });
});

describe("values to CEL", () => {
  it("types a bigint as int and a number as double", () => {
    expect(fromValue({ retries: 3n, min_effect: 0.03, five: 5, name: "x", on: true })).toEqual({
      retries: "int",
      min_effect: "double",
      five: "double",
      name: "string",
      on: "bool",
    });
  });

  it("unifies the items of a list", () => {
    expect(
      fromValue([
        { metric: "peak_rss", max_regression: 0.1 },
        { suite: "bench/", max_regression: 2n },
      ]),
    ).toEqual([{ metric: "string", max_regression: "double", suite: "string" }]);
    expect(fromValue([])).toEqual(["dyn"]);
    expect(fromValue(["a", 1n])).toEqual(["dyn"]);
  });

  it("intersects to the fields every shape has", () => {
    const a = fromValue({ verify_commands: { test: "t", build: "b" }, cpu: 4n });
    const b = fromValue({ verify_commands: { test: "t" }, cpu: 2.5 });
    expect(intersect(a, b)).toEqual({ verify_commands: { test: "string" }, cpu: "dyn" });
    expect(unify("int", "double")).toBe("double");
  });
});

describe("shapes to engine declarations", () => {
  it("drops open fields and reports their paths", () => {
    expect(toDeclaration({ a: "string", b: "dyn", c: ["dyn"] }, "x")).toEqual({
      declaration: { a: "string" },
      open: ["x.b", "x.c[]"],
    });
    const { variables, open } = toVariables({ plan: { touches_iam: "bool" }, event: "dyn" });
    expect(variables).toEqual({ plan: { touches_iam: "bool" } });
    expect(open).toEqual(["event"]);
  });

  it("produces declarations the checker accepts", () => {
    const { variables } = toVariables({
      params: fromValue({ min_effect: 0.03, retries: 2n }),
      plan: fromJsonSchema({
        type: "object",
        properties: { touches_iam: { type: "boolean" }, deleted: { type: "integer" } },
      }),
    });
    const check = (expression: string) =>
      checkExpression({ expression, site: "condition", expect: "bool", variables });
    expect(check("plan.touches_iam || plan.deleted > params.retries")).toMatchObject({ ok: true });
    expect(check("params.min_effect / 2.0 > 0.01")).toMatchObject({ ok: true });
    expect(check("params.min_effect / 2 > 0.01")).toMatchObject({ ok: false });
    expect(check("plan.nope")).toMatchObject({ ok: false, message: "undefined field 'nope'" });
    expect(
      checkExpression({
        expression: "plan.deleted",
        site: "template",
        expect: "string",
        variables,
      }),
    ).toMatchObject({ ok: false, message: "expected string result, got int" });
  });
});
