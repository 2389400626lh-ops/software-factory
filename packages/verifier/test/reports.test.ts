import { describe, expect, it } from "vitest";
import { parseGoReport, parseJUnit } from "../src/reports.ts";

describe("test reports", () => {
  it("reads nested suites, escaped IDs, status and fractional seconds", () => {
    const result = parseJUnit(`<?xml version="1.0"?>
      <testsuites><testsuite name="suite"><testcase name="a &amp; b" classname="example" time="0.125">
        <failure><![CDATA[a < b]]></failure></testcase>
        <testcase name="skip"><skipped/></testcase>
        <testcase name="error"><error message="setup"/></testcase>
        <testcase name="pass" time="1e-3"/>
      </testsuite></testsuites>`);
    expect(result.map(({ name, status, durationMs }) => [name, status, durationMs])).toEqual([
      ["a & b", "failed", 125],
      ["skip", "skipped", 0],
      ["error", "error", 0],
      ["pass", "passed", 1],
    ]);
    expect(result[0]?.className).toBe("example");
  });

  it("handles a single suite and rejects truncated XML and document types", () => {
    expect(parseJUnit('<testsuite><testcase name="one"/></testsuite>')[0]?.status).toBe("passed");
    expect(() => parseJUnit('<testsuite><testcase name="one"/>')).toThrow();
    expect(() => parseJUnit("<!DOCTYPE testsuite><testsuite/>")).toThrow();
  });

  it("ignores Go package summaries while retaining subtest failures", () => {
    const report = [
      { Action: "run", Test: "TestFoo/bar", Package: "example/a" },
      { Action: "fail", Test: "TestFoo/bar", Package: "example/a", Elapsed: 0.25 },
      { Action: "fail", Package: "example/a" },
    ]
      .map((entry) => JSON.stringify(entry))
      .join("\n");
    expect(parseGoReport(report)).toEqual([
      { className: "example/a", name: "TestFoo/bar", status: "failed", durationMs: 250 },
    ]);
  });
});
