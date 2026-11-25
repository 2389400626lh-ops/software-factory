import { describe, expect, it } from "vitest";
import { parseDeepLink, runLink } from "../src/deep-link.ts";

describe("parseDeepLink", () => {
  it("opens a run", () => {
    expect(parseDeepLink("agentrail://runs/r_demo917")).toEqual({
      kind: "run",
      runId: "r_demo917",
      path: "/runs/r_demo917",
    });
  });

  it("accepts the path forms and a known tab", () => {
    expect(parseDeepLink("agentrail:///runs/r_1?tab=gates")?.path).toBe("/runs/r_1?tab=gates");
    expect(parseDeepLink("agentrail:runs/r_1")?.path).toBe("/runs/r_1");
    expect(parseDeepLink("agentrail://runs/r_1/")?.path).toBe("/runs/r_1");
  });

  it("drops an unknown tab", () => {
    expect(parseDeepLink("agentrail://runs/r_1?tab=evil")?.path).toBe("/runs/r_1");
  });

  it("opens the inbox for the bare scheme and for inbox", () => {
    expect(parseDeepLink("agentrail://")).toEqual({ kind: "inbox", path: "/" });
    expect(parseDeepLink("agentrail://inbox")).toEqual({ kind: "inbox", path: "/" });
  });

  it("refuses anything else", () => {
    for (const link of [
      "https://runs/r_1",
      "factory://runs/r_1",
      "agentrail://runs/../../etc",
      "agentrail://runs/r_1/approve",
      "agentrail://runs/x_1",
      "agentrail://runs/r_%2F..",
      `agentrail://runs/r_${"a".repeat(41)}`,
      "agentrail://approve/r_1",
      "not a url",
    ])
      expect(parseDeepLink(link), link).toBeNull();
  });

  it("honours another scheme (a dev build)", () => {
    expect(parseDeepLink("agentrail-dev://runs/r_1", "agentrail-dev")?.path).toBe("/runs/r_1");
    expect(parseDeepLink("agentrail://runs/r_1", "agentrail-dev")).toBeNull();
  });

  it("round-trips runLink", () => {
    expect(parseDeepLink(runLink("r_abc"))?.path).toBe("/runs/r_abc");
    expect(() => runLink("nope")).toThrow();
  });
});
