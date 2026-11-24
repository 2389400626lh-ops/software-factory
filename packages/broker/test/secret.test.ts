import { describe, expect, it } from "vitest";
import { secret } from "../src/index.ts";

describe("Secret", () => {
  it("only gives up its value through expose()", () => {
    const token = secret("sim_rt_0123456789abcdef");
    expect(token.expose()).toBe("sim_rt_0123456789abcdef");
    expect(String(token)).toBe("[redacted]");
    expect(`${token}`).toBe("[redacted]");
    expect(JSON.stringify({ token, nested: [token] })).toBe(
      '{"token":"[redacted]","nested":["[redacted]"]}',
    );
    expect(Object.keys(token)).toEqual([]);
    expect(JSON.stringify(Object.entries(token))).toBe("[]");
  });
});
