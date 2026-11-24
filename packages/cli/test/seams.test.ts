import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { defaultSeams } from "../src/defaults.ts";
import { run } from "../src/main.ts";
import type { CelChecker, SchemaValidator, Seams } from "../src/seams.ts";
import type { ValidationReport } from "../src/validate.ts";

const fixtures = join(import.meta.dirname, "fixtures");

function report(name: string, seams: Seams): ValidationReport {
  const out = run(["validate", name, "--json"], { cwd: fixtures, seams });
  return JSON.parse(out.stdout) as ValidationReport;
}

describe("swapping the seams", () => {
  it("a real CEL checker replaces the stub: no 'not type-checked' warnings, its errors surface", () => {
    const cel: CelChecker = {
      name: "fake-typed",
      stub: false,
      check: ({ expression }) =>
        expression.includes("risk.tier")
          ? { ok: false, message: "undeclared reference to 'risk'", offset: 0 }
          : { ok: true, typeChecked: true, type: "bool" },
    };
    const r = report("valid-minimal", { ...defaultSeams(), cel });
    expect(r.seams.cel).toEqual({ name: "fake-typed", stub: false });
    expect(r.problems.some((p) => p.code === "cel-not-type-checked")).toBe(false);
    const errs = r.problems.filter((p) => p.code === "cel-error");
    expect(errs.map((p) => [p.file, p.line, p.column, p.message])).toEqual([
      [
        ".factory/workflows/dev.issue-to-pr.yaml",
        18,
        38,
        `CEL expression "risk.tier != 'low'": undeclared reference to 'risk' (at character 0)`,
      ],
      [
        ".factory/workflows/dev.issue-to-pr.yaml",
        25,
        45,
        `template expression "risk.tier == 'high' ? 'two' : 'one'": undeclared reference to 'risk' (at character 0)`,
      ],
    ]);
    expect(r.ok).toBe(false);
  });

  it("tells the checker which site an expression sits in", () => {
    const seen: Array<[string, string, string]> = [];
    const cel: CelChecker = {
      name: "spy",
      stub: false,
      check: ({ expression, site, expect }) => {
        seen.push([expression, site, expect]);
        return { ok: true, typeChecked: true };
      },
    };
    report("valid-minimal", { ...defaultSeams(), cel });
    expect(seen).toContainEqual(["change.lines_changed > 400", "risk-classify", "bool"]);
    expect(seen).toContainEqual(["risk.tier != 'low'", "stage-when", "bool"]);
    expect(seen).toContainEqual(["triage.profile", "template", "any"]);
    expect(seen).toContainEqual([
      "change.paths.all(p, !p.startsWith('.factory/'))",
      "condition",
      "bool",
    ]);
  });

  it("a real schema validator replaces the stub; its JSON pointers become line and column", () => {
    const schemas: SchemaValidator = {
      name: "fake-schema",
      stub: false,
      validate: (kind, doc) => {
        const name = (doc as { metadata?: { name?: string } }).metadata?.name;
        if (kind === "WorkflowTemplate") {
          return [
            { path: "/spec/stages/1/id", message: "value is not allowed" },
            { path: "/metadata/name", message: "bad name", at: "key" },
            { path: "/spec/nowhere/deep", message: "path that doesn't exist" },
          ];
        }
        return name === undefined ? [] : [];
      },
    };
    const r = report("valid-minimal", { ...defaultSeams(), schemas });
    const schema = r.problems.filter((p) => p.code === "schema");
    expect(schema.map((p) => [p.line, p.column, p.message])).toEqual([
      [3, 13, "bad name"],
      [5, 3, "path that doesn't exist"],
      [18, 13, "value is not allowed"],
    ]);
    expect(r.seams.schemas).toEqual({ name: "fake-schema", stub: false });
  });
});

describe("exit codes and output", () => {
  it("warnings never fail the run", () => {
    const out = run(["validate", "valid-minimal"], { cwd: fixtures });
    expect(out.code).toBe(0);
    expect(out.stdout).toContain("warning");
    expect(out.stdout).toContain("0 errors");
  });

  it("errors fail the run", () => {
    expect(run(["validate", "broken-cel"], { cwd: fixtures }).code).toBe(1);
  });

  it("a bad command line exits 2", () => {
    expect(run(["validate", "--nope"], { cwd: fixtures }).code).toBe(2);
    expect(run(["frobnicate"], { cwd: fixtures }).code).toBe(2);
    expect(run(["validate", "a", "b"], { cwd: fixtures }).code).toBe(2);
  });

  it("finds .factory upward when no directory is given", () => {
    const deep = join(fixtures, "valid-minimal", ".factory", "gates");
    expect(run(["validate"], { cwd: deep }).code).toBe(0);
  });

  it("accepts the .factory directory itself", () => {
    expect(run(["validate", join(fixtures, "valid-minimal", ".factory")], { cwd: "/" }).code).toBe(
      0,
    );
  });

  it("prints help and version", () => {
    expect(run(["--help"], { cwd: fixtures }).stdout).toContain("factory validate");
    expect(run(["--version"], { cwd: fixtures }).stdout).toMatch(/^\d+\.\d+\.\d+\n$/);
  });
});
