import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { MAX_FINDINGS, OUTPUT_SCHEMA, parseJudgeOutput, strictWireSchema } from "../src/index.ts";

const finding = fc.record({
  severity: fc.constantFrom("info", "low", "medium", "high"),
  message: fc.string({ minLength: 1, maxLength: 200 }),
  path: fc.option(fc.string({ minLength: 1 }), { nil: null }),
  line: fc.option(fc.integer({ min: 1, max: 100_000 }), { nil: null }),
});
const output = fc.record({
  verdict: fc.constantFrom("pass", "fail", "inconclusive"),
  findings: fc.array(finding, { maxLength: 5 }),
  confidence: fc.double({ min: 0, max: 1, noNaN: true }),
});

describe("parseJudgeOutput", () => {
  it("accepts every well-formed answer, as is", () => {
    fc.assert(
      fc.property(output, (o) => {
        const r = parseJudgeOutput(JSON.stringify(o));
        expect(r).toEqual({ ok: true, output: JSON.parse(JSON.stringify(o)) });
      }),
    );
  });

  it("rejects any answer missing a required field", () => {
    fc.assert(
      fc.property(output, fc.constantFrom("verdict", "findings", "confidence"), (o, key) => {
        const copy: Record<string, unknown> = { ...o };
        delete copy[key];
        expect(parseJudgeOutput(JSON.stringify(copy)).ok).toBe(false);
      }),
    );
  });

  it("rejects too many findings and over-long messages", () => {
    const f = { severity: "low", message: "m", path: null, line: null };
    const many = { verdict: "fail", findings: Array(MAX_FINDINGS + 1).fill(f), confidence: 1 };
    expect(parseJudgeOutput(JSON.stringify(many)).ok).toBe(false);
    const long = {
      verdict: "fail",
      findings: [{ ...f, message: "x".repeat(2001) }],
      confidence: 1,
    };
    expect(parseJudgeOutput(JSON.stringify(long)).ok).toBe(false);
  });

  it("names the rule, never echoes the model's text", () => {
    const r = parseJudgeOutput(
      JSON.stringify({ verdict: "SECRET-ish text", findings: [], confidence: 1 }),
    );
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.error).toContain("/verdict");
      expect(r.error).not.toContain("SECRET-ish");
    }
  });
});

describe("strictWireSchema", () => {
  it("keeps the structure and drops range keywords", () => {
    const wire = strictWireSchema(OUTPUT_SCHEMA) as Record<string, unknown>;
    const text = JSON.stringify(wire);
    expect(text).not.toContain("maxLength");
    expect(text).not.toContain("minimum");
    expect(wire.required).toEqual(["verdict", "findings", "confidence"]);
    expect(wire.additionalProperties).toBe(false);
  });
});
