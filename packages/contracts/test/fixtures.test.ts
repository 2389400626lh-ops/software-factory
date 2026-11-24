import { describe, expect, it } from "vitest";
import { type SchemaKind, validate } from "../src/index.ts";
import { invalidDir, type Json, listFiles, readText, readYaml } from "./support.ts";

interface Expectation {
  /** The schema the fixture is checked against. */
  readonly kind: SchemaKind;
  /** The mistake, in one sentence. */
  readonly why: string;
  readonly error: {
    /** JSON Pointer to the offending value. */
    readonly pointer: string;
    /** The JSON Schema keyword that must fail there. */
    readonly keyword: string;
    /** Keyword details that must match, e.g. `{ "missingProperty": "policy" }`. */
    readonly params?: Json;
  };
}

const fixtures = listFiles(invalidDir, ".yaml").map((file) => file.replace(/\.yaml$/, ""));

describe("invalid fixtures", () => {
  it("each have a sidecar naming the expected error", () => {
    expect(fixtures.length).toBeGreaterThanOrEqual(15);
    const sidecars = listFiles(invalidDir, ".expect.json").map((file) =>
      file.replace(/\.expect\.json$/, ""),
    );
    expect(sidecars).toEqual(fixtures);
  });

  for (const name of fixtures) {
    it(`rejects ${name}`, () => {
      const expected = JSON.parse(readText(`${invalidDir}/${name}.expect.json`)) as Expectation;
      const docs = readYaml(`${invalidDir}/${name}.yaml`);
      expect(docs).toHaveLength(1);
      expect(
        readText(`${invalidDir}/${name}.yaml`).startsWith(`# INVALID: ${expected.why}\n`),
      ).toBe(true);

      const result = validate(expected.kind, docs[0]);
      expect(result.ok).toBe(false);
      const errors = result.ok ? [] : result.errors;
      const match = errors.find(
        (error) =>
          error.pointer === expected.error.pointer &&
          error.keyword === expected.error.keyword &&
          Object.entries(expected.error.params ?? {}).every(
            ([key, value]) => error.params[key] === value,
          ),
      );
      expect(
        match,
        `got ${JSON.stringify(errors.map((e) => [e.pointer, e.keyword, e.params]))}`,
      ).toBeDefined();
    });
  }
});
