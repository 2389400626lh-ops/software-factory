import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { sseParser } from "../src/sse.ts";

describe("sseParser", () => {
  it("parses the server's frames: retry, ids, data and keepalive comments", () => {
    const p = sseParser();
    const text =
      'retry: 2000\n\n: keepalive\n\nid: local:1\ndata: {"a":1}\n\nid: local:2\ndata: {"b":2}\n\n';
    expect(p.feed(text)).toEqual([
      { id: "local:1", event: "message", data: '{"a":1}' },
      { id: "local:2", event: "message", data: '{"b":2}' },
    ]);
  });

  it("joins multi-line data, keeps event names, accepts CRLF and CR", () => {
    const p = sseParser();
    expect(p.feed("event: x\r\ndata: one\r\ndata:two\r\r\n")).toEqual([
      { event: "x", data: "one\ntwo" },
    ]);
  });

  it("gives the same messages however the text is split", () => {
    const text =
      'id: n:1\ndata: {"a":1}\n\n: c\n\nid: n:2\r\ndata: x\r\ndata: y\r\n\r\nretry: 5\n\n';
    const whole = sseParser().feed(text);
    fc.assert(
      fc.property(fc.array(fc.integer({ min: 0, max: text.length }), { maxLength: 8 }), (cuts) => {
        const points = [...new Set(cuts)].sort((a, b) => a - b);
        const p = sseParser();
        const got = [];
        let from = 0;
        for (const at of [...points, text.length]) {
          got.push(...p.feed(text.slice(from, at)));
          from = at;
        }
        expect(got).toEqual(whole);
      }),
    );
  });

  it("dispatches nothing for a frame without data", () => {
    expect(sseParser().feed("id: n:1\n\n")).toEqual([]);
  });
});
