import { describe, expect, it } from "vitest";
import { checkExpression, compile, evaluate } from "../src/index.ts";

describe("typed CEL", () => {
  it("checks and evaluates a decimal gate with reusable bindings", () => {
    const checked = compile("ci95.lower >= 1.0 + params.min_effect");
    expect(checked.ok).toBe(true);
    if (!checked.ok) return;

    expect(checked.program.outputType).toBe("bool");
    const params = { min_effect: 0.05 };
    expect(evaluate(checked.program, { ci95: { lower: 1.08 }, params })).toEqual({
      ok: true,
      value: true,
    });
    expect(evaluate(checked.program, { ci95: { lower: 1.01 }, params })).toEqual({
      ok: true,
      value: false,
    });
    expect(evaluate(checked.program, { ci95: {}, params }).ok).toBe(false);
  });

  it("checks risk macros and int inputs", () => {
    const checked = compile(
      "change.paths.exists(p, p.startsWith('infra/')) && change.lines_changed > 400",
    );
    expect(checked.ok).toBe(true);
    if (!checked.ok) return;
    expect(
      evaluate(checked.program, { change: { paths: ["infra/main"], lines_changed: 401 } }),
    ).toEqual({ ok: true, value: true });
    expect(evaluate(checked.program, { change: { paths: [1], lines_changed: 401 } }).ok).toBe(
      false,
    );
  });

  it("rejects an unknown field with a position across lines and Unicode", () => {
    const expression = "'🍨' != '' &&\n  risk.tire == 'high'";
    const checked = compile(expression);
    expect(checked.ok).toBe(false);
    if (checked.ok) return;
    expect(checked.errors[0]).toMatchObject({
      line: 2,
      column: 7,
      offset: expression.indexOf(".tire"),
    });
    expect(checked.errors[0]?.message).toContain("tire");
  });

  it("rejects the wrong type for a string method", () => {
    const checked = compile("change.paths.exists(p, p.startsWith(true))");
    expect(checked.ok).toBe(false);
    if (!checked.ok) expect(checked.errors[0]?.message).toContain("startsWith");
  });

  it("rejects string vs numeric ordering", () => {
    expect(compile("risk.tier < 2").ok).toBe(false);
    expect(compile("risk.tier == 2").ok).toBe(false);
  });

  it("rejects a non-boolean condition and allows a string template", () => {
    const expression = "risk.tier == 'high' ? 'two' : 'one'";
    expect(compile(expression).ok).toBe(false);
    const checked = compile(expression, { expect: "string" });
    expect(checked.ok).toBe(true);
    if (!checked.ok) return;
    expect(checked.program.outputType).toBe("string");
    expect(evaluate(checked.program, { risk: { tier: "high" } })).toEqual({
      ok: true,
      value: "two",
    });
  });

  it("reports syntax errors and rejects an implicit clock", () => {
    expect(compile("risk.").ok).toBe(false);
    expect(compile("now() > timestamp('2026-01-01T00:00:00Z')").ok).toBe(false);
  });

  it("checks caller-declared records and uses the CLI site's variable scope", () => {
    expect(compile("score.value > 0", { variables: { score: { value: "int" } } }).ok).toBe(true);
    expect(
      checkExpression({ expression: "risk.tier == 'low'", site: "risk-classify", expect: "bool" }),
    ).toMatchObject({ ok: false, offset: 0 });
    expect(checkExpression({ expression: "work.repo", site: "template", expect: "any" })).toEqual({
      ok: true,
      typeChecked: true,
      type: "string",
    });
  });

  it("aborts a nested comprehension on the cost limit", () => {
    const checked = compile("change.paths.all(x, change.paths.all(y, x == x && y == y))");
    expect(checked.ok).toBe(true);
    if (!checked.ok) return;
    const result = evaluate(checked.program, { change: { paths: Array(300).fill("a") } });
    expect(result).toMatchObject({ ok: false, error: { code: "cost_limit" } });
  });
  it("limits materialized output independently of evaluation cost", () => {
    const checked = compile("xs.map(x, xs.map(y, text))", {
      variables: { xs: ["int"], text: "string" },
      expect: "any",
    });
    expect(checked.ok).toBe(true);
    if (!checked.ok) return;
    const result = evaluate(checked.program, { xs: Array(24).fill(1), text: "a".repeat(1024) });
    expect(result).toMatchObject({ ok: false, error: { code: "output_limit" } });
  });

  it("accepts time only through an explicit binding", () => {
    const checked = compile("timestamp(input_time).getFullYear() == 2026", {
      variables: { input_time: "string" },
    });
    expect(checked.ok).toBe(true);
    if (!checked.ok) return;
    expect(evaluate(checked.program, { input_time: "2026-01-01T00:00:00Z" })).toEqual({
      ok: true,
      value: true,
    });
  });

  it("rejects unordered comprehensions and distinguishes missing fields", () => {
    expect(compile("{'a': 1, 'b': 2}.map(key, key)", { expect: "any" }).ok).toBe(false);
    const checked = compile("has(ci95.lower)");
    expect(checked.ok).toBe(true);
    if (!checked.ok) return;
    expect(evaluate(checked.program, { ci95: {} })).toEqual({ ok: true, value: false });
  });

  it("reuses a checked program after cache eviction", () => {
    const checked = compile("risk.tier == 'high'");
    expect(checked.ok).toBe(true);
    if (!checked.ok) return;
    for (let i = 0; i < 128; i++) {
      expect(compile(`work.id == '${i}'`).ok).toBe(true);
    }
    expect(evaluate(checked.program, { risk: { tier: "high" } })).toEqual({
      ok: true,
      value: true,
    });
  });
});

describe("dynamic CEL", () => {
  it("binds nested JSON through dynamic variables, list elements and map values", () => {
    const checked = compile("[data.nested, xs[0].nested, lookup['key'].nested]", {
      variables: { data: "dyn", xs: ["dyn"], lookup: ["map", "dyn"] },
      expect: "any",
    });
    expect(checked.ok).toBe(true);
    if (!checked.ok) return;
    const object = { nested: [null, true, "x", 3, 0.5, { z: 2, a: 1 }] };
    const expected = [
      null,
      true,
      "x",
      3n,
      0.5,
      new Map([
        ["a", 1n],
        ["z", 2n],
      ]),
    ];
    const result = evaluate(checked.program, {
      data: object,
      xs: [object],
      lookup: { key: object },
    });
    expect(result).toEqual({ ok: true, value: [expected, expected, expected] });
    expect(
      evaluate(checked.program, { data: object, xs: [object], lookup: [object] }),
    ).toMatchObject({
      ok: false,
      error: { code: "invalid_bindings" },
    });
  });

  it("binds named and additional fields in open records", () => {
    const checked = compile("report.count == 2 && has(report.extra) && report.extra.ok", {
      variables: { report: ["record", { count: "int" }, "dyn"] },
    });
    expect(checked.ok).toBe(true);
    if (!checked.ok) return;
    expect(evaluate(checked.program, { report: { count: 2, extra: { ok: true } } })).toEqual({
      ok: true,
      value: true,
    });
    expect(evaluate(checked.program, { report: { count: 2 } })).toEqual({ ok: true, value: false });
    expect(evaluate(checked.program, { report: { count: 2.5 } })).toMatchObject({
      ok: false,
      error: { code: "invalid_bindings" },
    });
  });

  it("keeps numeric types distinct at runtime", () => {
    const env = { variables: { value: "dyn" }, expect: "any" } as const;
    const types = compile("[type(value.i), type(value.d), type(value.big)]", env);
    expect(types.ok).toBe(true);
    if (types.ok) {
      expect(
        evaluate(types.program, { value: { i: -9007199254740991, d: 0.5, big: 2 ** 53 } }),
      ).toEqual({
        ok: true,
        value: [{ type: "int" }, { type: "double" }, { type: "double" }],
      });
    }
    const mixed = compile("value + 1.0", env);
    expect(mixed.ok).toBe(true);
    if (mixed.ok) {
      expect(evaluate(mixed.program, { value: 1 })).toMatchObject({
        ok: false,
        error: { code: "evaluation", message: expect.stringContaining("no such overload") },
      });
      expect(evaluate(mixed.program, { value: 0.5 })).toEqual({ ok: true, value: 1.5 });
    }
  });

  it("checks a dynamic result against the site's expected type at evaluation", () => {
    const checked = compile("data.enabled", { variables: { data: "dyn" } });
    expect(checked.ok).toBe(true);
    if (!checked.ok) return;
    expect(checked.program.outputType).toBe("dyn");
    expect(evaluate(checked.program, { data: { enabled: true } })).toEqual({
      ok: true,
      value: true,
    });
    expect(evaluate(checked.program, { data: { enabled: "true" } })).toMatchObject({
      ok: false,
      error: { code: "evaluation", message: "expected bool result, got string" },
    });
    expect(evaluate(checked.program, { data: {} })).toMatchObject({
      ok: false,
      error: { code: "evaluation" },
    });
  });

  it("enforces the cost limit in dynamic list comprehensions", () => {
    const checked = compile("xs.all(x, xs.all(y, x == x && y == y))", {
      variables: { xs: ["dyn"] },
    });
    expect(checked.ok).toBe(true);
    if (!checked.ok) return;
    expect(evaluate(checked.program, { xs: Array(300).fill({ n: 1 }) })).toMatchObject({
      ok: false,
      error: { code: "cost_limit" },
    });
    expect(compile("xs.all(x, true)", { variables: { xs: "dyn" } }).ok).toBe(false);
    expect(compile("xs.all(x, true)", { variables: { xs: ["map", "dyn"] } }).ok).toBe(false);
  });

  it("bounds dynamic request size, value depth and expanded output", () => {
    const checked = compile("xs.map(x, xs.map(y, data))", {
      variables: { xs: ["dyn"], data: "dyn" },
      expect: "any",
    });
    expect(checked.ok).toBe(true);
    if (!checked.ok) return;
    expect(evaluate(checked.program, { xs: [], data: "a".repeat(256 * 1024) })).toMatchObject({
      ok: false,
      error: { message: "CEL request exceeds 256 KiB" },
    });
    let nested: unknown = null;
    for (let i = 0; i < 100; i++) nested = { child: nested };
    expect(evaluate(checked.program, { xs: [], data: nested })).toMatchObject({
      ok: false,
      error: { code: "invalid_bindings", message: expect.stringContaining("maximum depth") },
    });
    expect(
      evaluate(checked.program, { xs: Array(24).fill(null), data: { text: "a".repeat(1024) } }),
    ).toMatchObject({
      ok: false,
      error: { code: "output_limit" },
    });
  });
});
