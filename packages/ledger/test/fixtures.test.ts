/**
 * Invalid LedgerEntry fixtures, in the layout of schemas/v1beta1/fixtures/invalid: one document
 * per `<name>.yaml` with its mistake in the first line, and a `<name>.expect.json` sidecar naming
 * the error. They live here until `factory validate` knows the LedgerEntry kind.
 */

import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { validate } from "@agentrail/contracts";
import { describe, expect, it } from "vitest";
import { parseAllDocuments } from "yaml";

const dir = fileURLToPath(new URL("./fixtures/invalid/", import.meta.url));
const names = readdirSync(dir)
  .filter((file) => file.endsWith(".yaml"))
  .map((file) => file.replace(/\.yaml$/, ""))
  .sort();

type Expectation = {
  kind: "LedgerEntry";
  why: string;
  error: { pointer: string; keyword: string; params?: Record<string, unknown> };
};

describe("invalid ledger entries", () => {
  it("each have a sidecar", () => {
    expect(names.length).toBeGreaterThanOrEqual(5);
    const sidecars = readdirSync(dir)
      .filter((file) => file.endsWith(".expect.json"))
      .map((file) => file.replace(/\.expect\.json$/, ""))
      .sort();
    expect(sidecars).toEqual(names);
  });

  for (const name of names) {
    it(`rejects ${name}`, () => {
      const expected = JSON.parse(readFileSync(`${dir}${name}.expect.json`, "utf8")) as Expectation;
      const text = readFileSync(`${dir}${name}.yaml`, "utf8");
      expect(text.startsWith(`# INVALID: ${expected.why}\n`)).toBe(true);
      const docs = parseAllDocuments(text);
      expect(docs).toHaveLength(1);
      const result = validate(expected.kind, docs[0]?.toJS());
      expect(result.ok).toBe(false);
      const errors = result.ok ? [] : result.errors;
      const match = errors.find(
        (e) =>
          e.pointer === expected.error.pointer &&
          e.keyword === expected.error.keyword &&
          Object.entries(expected.error.params ?? {}).every(([k, v]) => e.params[k] === v),
      );
      expect(
        match,
        JSON.stringify(errors.map((e) => [e.pointer, e.keyword, e.params])),
      ).toBeDefined();
    });
  }
});
