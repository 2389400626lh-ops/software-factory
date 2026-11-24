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
