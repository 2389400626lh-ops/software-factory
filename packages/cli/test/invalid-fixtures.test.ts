import { describe, expect, it } from "vitest";
import { run } from "../src/main.ts";
import { argsFor, INVALID_DIR, listInvalidFixtures, verify } from "./invalid-fixtures.ts";

/**
 * Exit criterion 3 / end-to-end check step 4, on the source: `factory validate` rejects every
 * invalid fixture in schemas/v1beta1/fixtures/invalid, reporting the keyword its `.expect.json`
 * names at the position of the expected JSON pointer. `bun run smoke` runs the same suite
 * through the compiled binary.
 */
const fixtures = listInvalidFixtures();

describe("invalid fixtures", () => {
  it("are all here", () => {
    expect(fixtures.length).toBeGreaterThanOrEqual(59);
  });

  for (const f of fixtures) {
    it(`rejects ${f.name} (${f.error.keyword} at ${f.error.pointer || "/"})`, () => {
      const human = run(argsFor(f, false), { cwd: INVALID_DIR });
      const json = run(argsFor(f, true), { cwd: INVALID_DIR });
      expect(verify(f, human, json)).toEqual([]);
    });
  }
});
