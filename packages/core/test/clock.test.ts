import fc from "fast-check";
import { expect, it } from "vitest";
import { tick } from "../src/index.ts";

it("string ordering survives skew, ties, origin changes and counter overflow", () => {
  fc.assert(
    fc.property(fc.array(fc.nat({ max: 100000 })), (times) => {
      let previous: string | undefined;
      for (const [i, time] of times.entries()) {
        const current = tick(i % 2 === 0 ? "z" : "a", time, previous);
        expect(current > (previous ?? "")).toBe(true);
        previous = current;
      }
    }),
  );
  expect(tick("a", 0, "0000000000000001-9999999999-z")).toBe("0000000000000002-0000000000-a");
  expect(tick("z", 100) > tick("a", 100)).toBe(true);
});

it("rejects a tick past the last representable timestamp", () => {
  expect(() => tick("a", 0, "8640000000000000-9999999999-z")).toThrow("HLC exhausted");
});
