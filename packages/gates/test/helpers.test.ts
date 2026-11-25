import { validateRef } from "@agentrail/contracts";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { GateSpec } from "../src/index.ts";
import {
  canonicalJson,
  DEFAULT_GATE_TIMEOUT_MS,
  definitionDigest,
  failureFingerprint,
  fallbackFingerprint,
  formatDuration,
  isRepeatedFailure,
  parseDuration,
  passFingerprint,
  resolveGate,
  sha256Hex,
  sha256HexSync,
  toSha256Ref,
} from "../src/index.ts";
import { capText, oneLine } from "../src/text.ts";

describe("sha256Hex", () => {
  it("matches the published test vectors", async () => {
    expect(await sha256Hex("")).toBe(
      "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
    );
    expect(await sha256Hex("abc")).toBe(
      "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
    );
  });
  it("hashes UTF-8 bytes", async () => {
    expect(await sha256Hex("é")).toBe(
      "4a99557e4033c3539de2eb65472017cad5f9557f7a0625a09f1c3f6e2ba69c4c",
    );
  });
});

describe("sha256HexSync", () => {
  it("matches the published test vectors, including the 448-bit padding boundary", () => {
    expect(sha256HexSync("")).toBe(
      "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
    );
    expect(sha256HexSync("abc")).toBe(
      "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
    );
    expect(sha256HexSync("abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq")).toBe(
      "248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1",
    );
  });
  it("agrees with WebCrypto on any text and length", async () => {
    await fc.assert(
      fc.asyncProperty(fc.string({ unit: "grapheme", maxLength: 300 }), async (text) => {
        expect(sha256HexSync(text)).toBe(await sha256Hex(text));
      }),
      { numRuns: 300 },
    );
    for (let n = 0; n < 200; n++) {
      const text = "x".repeat(n);
      expect(sha256HexSync(text)).toBe(await sha256Hex(text));
    }
  });
});

describe("canonicalJson", () => {
  it("sorts keys, drops undefined, and writes no whitespace", () => {
    expect(canonicalJson({ b: 1, a: [true, null, "x"], c: undefined, d: { z: 0, y: -0 } })).toBe(
      '{"a":[true,null,"x"],"b":1,"d":{"y":0,"z":0}}',
    );
  });
  it("writes a bigint as the integer it holds", () => {
    expect(canonicalJson({ max_files: 20n })).toBe(canonicalJson({ max_files: 20 }));
  });
  it("rejects what JSON can't hold", () => {
    expect(() => canonicalJson({ n: Number.NaN })).toThrow(TypeError);
    expect(() => canonicalJson({ f: () => 1 })).toThrow(TypeError);
  });
  it("does not depend on key order, and round-trips through JSON.parse", () => {
    fc.assert(
      fc.property(fc.jsonValue(), (value) => {
        const text = canonicalJson(value);
        expect(canonicalJson(JSON.parse(text))).toBe(text);
        expect(canonicalJson(shuffleKeys(value))).toBe(text);
      }),
    );
  });
});

function shuffleKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(shuffleKeys);
  if (typeof value !== "object" || value === null) return value;
  return Object.fromEntries(
    Object.entries(value)
      .reverse()
      .map(([k, v]) => [k, shuffleKeys(v)]),
  );
}

describe("definitionDigest", () => {
  const spec: GateSpec = {
    kind: "builtin.diff_limits",
    enforcement: "hard_mandatory",
    max_files: 20,
    max_lines: 600,
  };
  it("is a schema Sha256, the same for any key order", async () => {
    const digest = await definitionDigest(spec);
    expect(validateRef("common.schema.json#/$defs/Sha256", digest).ok).toBe(true);
    const reordered = {
      max_lines: 600,
      max_files: 20,
      enforcement: "hard_mandatory",
      kind: "builtin.diff_limits",
    } as GateSpec;
    expect(await definitionDigest(reordered)).toBe(digest);
  });
  it("changes when any field changes, including the enforcement level", async () => {
    const digest = await definitionDigest(spec);
    expect(await definitionDigest({ ...spec, max_files: 21 })).not.toBe(digest);
    expect(await definitionDigest({ ...spec, enforcement: "advisory" })).not.toBe(digest);
    expect(await definitionDigest({ ...spec, timeout: "5m" })).not.toBe(digest);
  });
});

describe("toSha256Ref", () => {
  it("accepts sha256:<hex> and bare hex, and nothing else", () => {
    const hex = "a".repeat(64);
    expect(toSha256Ref(`sha256:${hex}`)).toBe(`sha256:${hex}`);
    expect(toSha256Ref(hex)).toBe(`sha256:${hex}`);
    expect(toSha256Ref(hex.toUpperCase())).toBeUndefined();
    expect(toSha256Ref("a".repeat(40))).toBeUndefined();
    expect(toSha256Ref(`sha1:${hex}`)).toBeUndefined();
  });
});

describe("durations", () => {
  it("parses the schema's Duration", () => {
    expect(parseDuration("45s")).toBe(45_000);
    expect(parseDuration("10m")).toBe(600_000);
    expect(parseDuration("8h")).toBe(28_800_000);
    expect(parseDuration("7d")).toBe(604_800_000);
    expect(parseDuration("2w")).toBe(1_209_600_000);
  });
  it("rejects anything else", () => {
    for (const bad of [
      "",
      "10",
      "m",
      "0m",
      "01m",
      "1.5h",
      "10 m",
      "10min",
      "-5s",
      `${"9".repeat(20)}w`,
    ]) {
      expect(parseDuration(bad)).toBeUndefined();
    }
  });
  it("accepts exactly what the schema pattern accepts", () => {
    fc.assert(
      fc.property(fc.string({ maxLength: 6 }), (text) => {
        const valid = validateRef("common.schema.json#/$defs/Duration", text).ok;
        expect(parseDuration(text) !== undefined).toBe(valid);
      }),
    );
  });
  it("formats for people", () => {
    expect(formatDuration(250)).toBe("250ms");
    expect(formatDuration(45_000)).toBe("45s");
    expect(formatDuration(600_000)).toBe("10m");
    expect(formatDuration(90_000)).toBe("1m 30s");
    expect(formatDuration(5_400_000)).toBe("1h 30m");
    expect(formatDuration(90_061_000)).toBe("1d 1h");
  });
});

describe("resolveGate", () => {
  it("takes the timeout from the spec, or the default", async () => {
    const withTimeout = await resolveGate("post_merge_ci", {
      kind: "external_check",
      name: "ci/main",
      timeout: "30m",
      enforcement: "hard_mandatory",
    });
    expect(withTimeout).toMatchObject({
      ok: true,
      gate: { name: "post_merge_ci", timeoutMs: 1_800_000 },
    });

    const spec: GateSpec = { kind: "builtin.dedupe", enforcement: "advisory" };
    const plain = await resolveGate("dedupe", spec);
    expect(plain).toEqual({
      ok: true,
      gate: {
        name: "dedupe",
        spec,
        definitionDigest: await definitionDigest(spec),
        timeoutMs: DEFAULT_GATE_TIMEOUT_MS,
      },
    });
    const custom = await resolveGate("dedupe", spec, { defaultTimeoutMs: 5_000 });
    expect(custom.ok && custom.gate.timeoutMs).toBe(5_000);
  });
  it("returns an error for a timeout that is not a Duration", async () => {
    const result = await resolveGate("tests", {
      kind: "command",
      run: "bun test",
      timeout: "soon",
      enforcement: "hard_mandatory",
    });
    expect(result).toEqual({
      ok: false,
      error: { gate: "tests", message: 'timeout "soon" is not a duration such as "10m"' },
    });
  });
});

describe("fingerprints (§5.5: the same failure twice in a row stops the run)", () => {
  it("is the same for the same gate and parts in any order, with duplicates", async () => {
    const a = await failureFingerprint("tests", ["t2", "t1"]);
    expect(a).toMatch(/^[a-f0-9]{32}$/);
    expect(await failureFingerprint("tests", ["t1", "t2", "t1"])).toBe(a);
    expect(await failureFingerprint("tests", ["t1"])).not.toBe(a);
    expect(await failureFingerprint("lint", ["t1", "t2"])).not.toBe(a);
  });

  it("falls back to failing tests and paths, ignoring messages and line numbers", async () => {
    const base = { result: "fail" as const, summary: "2 failed" };
    const one = await fallbackFingerprint("tests", {
      ...base,
      findings: [
        { severity: "high", message: "expected 1, got 0", test: "handles null", line: 41 },
        { severity: "low", message: "unused import", path: "src/a.ts" },
      ],
    });
    const sameFailure = await fallbackFingerprint("tests", {
      ...base,
      summary: "2 failed in 3.2s",
      findings: [
        { severity: "low", message: "still unused", path: "src/a.ts", line: 7 },
        { severity: "high", message: "expected 1, got 2", test: "handles null", line: 44 },
      ],
    });
    expect(sameFailure).toBe(one);
    const otherTest = await fallbackFingerprint("tests", {
      ...base,
      findings: [{ severity: "high", message: "expected 1, got 0", test: "rounds totals" }],
    });
    expect(otherTest).not.toBe(one);
  });

  it("with no findings uses the summary with the numbers blanked", async () => {
    const three = await fallbackFingerprint("tests", {
      result: "fail",
      summary: "3 tests failed in 41s",
    });
    const four = await fallbackFingerprint("tests", {
      result: "fail",
      summary: "4 tests failed in 39s",
    });
    const build = await fallbackFingerprint("tests", { result: "fail", summary: "build failed" });
    expect(four).toBe(three);
    expect(build).not.toBe(three);
    // The result is part of it: an error is not the same failure as a fail.
    expect(
      await fallbackFingerprint("tests", { result: "error", summary: "3 tests failed in 41s" }),
    ).not.toBe(three);
    // A timeout is its own failure.
    const timeout = await fallbackFingerprint(
      "tests",
      { result: "fail", summary: "Timed out after 10m" },
      true,
    );
    expect(timeout).toBe(await failureFingerprint("tests", ["timeout"]));
  });

  it("a pass fingerprint covers every blocking gate, in any order", async () => {
    const a = await passFingerprint([
      { gate: "tests", fingerprint: "f1" },
      { gate: "lint", fingerprint: "f2" },
    ]);
    const b = await passFingerprint([
      { gate: "lint", fingerprint: "f2" },
      { gate: "tests", fingerprint: "f1" },
    ]);
    expect(a).toBe(b);
    expect(await passFingerprint([{ gate: "tests", fingerprint: "f1" }])).not.toBe(a);
    expect(await passFingerprint([])).toBeUndefined();
  });

  it("isRepeatedFailure compares two passes in a row", () => {
    expect(isRepeatedFailure({ fingerprint: "x" }, { fingerprint: "x" })).toBe(true);
    expect(isRepeatedFailure({ fingerprint: "x" }, { fingerprint: "y" })).toBe(false);
    expect(isRepeatedFailure(undefined, { fingerprint: "x" })).toBe(false);
    // A satisfied pass has no fingerprint, so it never repeats anything.
    expect(isRepeatedFailure({}, {})).toBe(false);
    expect(isRepeatedFailure({ fingerprint: "x" }, {})).toBe(false);
  });
});

describe("text helpers", () => {
  it("oneLine flattens whitespace and caps the length", () => {
    expect(oneLine("  a\n  b\tc  ")).toBe("a b c");
    expect(oneLine("x".repeat(400)).length).toBe(300);
    expect(oneLine("x".repeat(400)).endsWith("…")).toBe(true);
  });
  it("capText keeps short text whole", () => {
    expect(capText("short", 100)).toEqual({ text: "short", truncated: false });
  });
  it("capText keeps the start and the end of long text and says what it left out", () => {
    const lines = Array.from({ length: 400 }, (_, i) => `line ${i}`).join("\n");
    const capped = capText(lines, 400);
    expect(capped.truncated).toBe(true);
    expect(capped.text.startsWith("line 0\n")).toBe(true);
    expect(capped.text.endsWith("line 399")).toBe(true);
    expect(capped.text).toMatch(/… \[\d+ characters omitted\] …/);
    // The marker is the only thing added.
    expect(capped.text.length).toBeLessThan(400 + 60);
  });
  it("capText never returns more than the budget plus its marker", () => {
    fc.assert(
      fc.property(
        fc.string({ maxLength: 2_000 }),
        fc.integer({ min: 0, max: 500 }),
        (text, max) => {
          const capped = capText(text, max);
          expect(capped.truncated).toBe(text.length > max);
          if (!capped.truncated) expect(capped.text).toBe(text);
          else expect(capped.text.length).toBeLessThanOrEqual(max + 50);
        },
      ),
    );
  });
});
