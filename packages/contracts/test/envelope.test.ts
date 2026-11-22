import { describe, expect, it } from "vitest";
import { formatEventId, parseEventId } from "../src/index.ts";

describe("event ids", () => {
  it("round-trips node and seq", () => {
    const id = formatEventId("laptop-a", 42);
    expect(id).toBe("laptop-a:42");
    expect(parseEventId(id)).toEqual({ node: "laptop-a", seq: 42 });
  });

  it("rejects bad seqs and node ids", () => {
    expect(() => formatEventId("laptop-a", 0)).toThrow(RangeError);
    expect(() => formatEventId("laptop-a", 1.5)).toThrow(RangeError);
    expect(() => formatEventId("bad:node", 1)).toThrow(RangeError);
    expect(() => parseEventId("laptop-a:01")).toThrow(RangeError);
    expect(() => parseEventId("laptop-a")).toThrow(RangeError);
  });
});
