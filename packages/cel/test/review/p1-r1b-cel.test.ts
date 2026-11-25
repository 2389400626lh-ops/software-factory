/**
 * REVIEW P1-R1b: proofs for the CEL findings in docs/reviews/p1-r1b-codex-code.md.
 *
 * Each test is skipped so CI stays green until the finding is fixed. To see one fail, change
 * `it.skip(` to `it(`. Every test here fails on the code as reviewed (main at 0b67cc3).
 */
import { expect, it } from "vitest";
import { compile, evaluate, fromJsonSchema } from "../../src/index.ts";

it.skip("CEL-01: the cost limit also counts `+` on dynamic operands", () => {
  const s = "x".repeat(200_000);
  const run = (expression: string, variables: Parameters<typeof compile>[1], bindings: object) => {
    const compiled = compile(expression, { ...variables, expect: "int" });
    if (!compiled.ok) throw new Error(compiled.errors[0]?.message);
    const result = evaluate(compiled.program, bindings as Record<string, unknown>);
    return result.ok ? `value ${result.value}` : result.error.code;
  };
  // Declared as a string, the 800,000-character result is refused (holds today).
  expect(run("size(s + s + s + s)", { variables: { s: "string" } }, { s })).toBe("cost_limit");
  // Read through `dyn`, the same expression is charged almost nothing. Got: "value 800000".
  expect(
    run("size(p.s + p.s + p.s + p.s)", { variables: { p: ["map", "dyn"] } }, { p: { s } }),
  ).toBe("cost_limit");
});

it.skip("CEL-02: a schema that refers to itself gives a declaration the engine accepts", () => {
  // A tree node with four links to its own type.
  const id = "https://schemas.example/node.schema.json";
  const schema = {
    $id: id,
    type: "object",
    additionalProperties: false,
    properties: {
      name: { type: "string" },
      parent: { $ref: "#" },
      left: { $ref: "#" },
      right: { $ref: "#" },
      next: { $ref: "#" },
    },
  };
  const node = fromJsonSchema(schema, { base: id, schemas: [{ id, schema }] });
  // Got: a 1.4 MB declaration (4^8 nested records), which no request can carry.
  expect(JSON.stringify(node).length).toBeLessThan(256 * 1024);
  // Got: { ok: false, errors: [{ message: "CEL request exceeds 256 KiB" }] }.
  expect(compile("node.name == 'root'", { variables: { node } })).toMatchObject({ ok: true });
});
