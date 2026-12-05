import { requestDigest } from "@agentrail/core";
import { describe, expect, it } from "vitest";
import {
  type CaseManifest,
  cassetteKey,
  loadCaseManifest,
  loadCassettes,
  manifestDigest,
  type ReplayCall,
  type ReplayPlan,
  runReplay,
  type Variant,
} from "../src/index.ts";

function fixture() {
  const manifest: CaseManifest = {
    version: 1,
    classification: "unrestricted",
    sources: ["a", "b", "c", "ref"].map((id) => ({
      id,
      family: id,
      contentDigest: requestDigest(id),
      classification: "unrestricted",
    })),
    trainingSources: ["ref"],
    promptSources: [],
    cases: ["a", "b", "c"].map((id, i) => ({
      id,
      split: "holdout",
      sourceIds: [id],
      baseSnapshot: requestDigest({ input: id }),
      expectedGates: { lint: true },
      humanOutcome: i === 1 ? "decline" : "accept",
      ...(i === 0 ? { humanReviewMs: 1200 } : i === 1 ? { humanReviewMs: 0 } : {}),
    })),
  };
  const tool: ReplayCall = {
    kind: "tool",
    model: "test-model",
    payload: { tool: "read", path: "input" },
    toolSchema: { input: "string" },
  };
  const call: ReplayCall = {
    kind: "model",
    model: "test-model",
    payload: { messages: [{ role: "user", content: "Review π" }] },
    toolSchema: null,
  };
  const calls = Object.fromEntries(manifest.cases.map((c) => [c.id, [tool, call]]));
  const baseline: ReplayPlan = { configDigest: requestDigest("v1"), calls };
  const candidate: ReplayPlan = { configDigest: requestDigest("v2"), calls };
  const entries: { key: string | null; response: unknown }[] = [];
  for (const c of manifest.cases) {
    for (const variant of ["baseline", "candidate"] as const) {
      const configDigest = variant === "baseline" ? baseline.configDigest : candidate.configDigest;
      const scope = { variant, caseId: c.id, baseSnapshot: c.baseSnapshot, configDigest };
      const key = cassetteKey({ ...scope, previous: null, call: tool });
      const response = { data: c.id };
      entries.push({ key, response });
      entries.push({
        key: cassetteKey({ ...scope, previous: requestDigest({ key, response }), call }),
        response: {
          gates: c.id === "c" && variant === "candidate" ? {} : { lint: true },
          decision: variant === "baseline" ? "decline" : c.humanOutcome,
        },
      });
    }
  }
  function input(rows: unknown = entries) {
    const result = loadCassettes(JSON.stringify(rows));
    if (!result.ok) throw Error(result.error.code);
    return {
      manifestJson: JSON.stringify(manifest),
      manifestDigest: manifestDigest(manifest),
      baseline,
      candidate,
      store: result.store,
    };
  }
  return { manifest, entries, input };
}

describe("pinned offline replay", () => {
  it("compares only complete pairs and preserves measured zero and unknown review time", () => {
    const { input } = fixture();
    const result = runReplay(input());
    if (!result.ok) throw Error(result.error.code);
    expect(result.report.coverage).toEqual({
      total: 3,
      paired: 2,
      excluded: 1,
      baselineMissing: 0,
      candidateMissing: 1,
    });
    expect(result.report.rows.map((r) => r.delta)).toEqual([1, 0, null]);
    expect(result.report.pairedScores).toEqual({
      deltaPoints: 1,
      possiblePoints: 4,
      baseline: { pass: 1, fail: 1, denominator: 2 },
      candidate: { pass: 2, fail: 0, denominator: 2 },
    });
    expect(result.report.humanReviewMs).toEqual({ measured: 2, missing: 1, total: "1200" });
    expect(result.reportDigest).toBe(
      "sha256:d8241ae78d2692dca6dcb41b3b0dca6fd516082ca896ab4781fb778057f4f083",
    );
  });
  it("scores test and holdout independently and rejects a family shared by both", () => {
    const { manifest, input } = fixture();
    manifest.cases[0]!.split = "test";
    const result = runReplay(input());
    if (!result.ok) throw Error(result.error.code);
    expect(result.report.splits.test.pairedScores).toMatchObject({
      deltaPoints: 1,
      possiblePoints: 2,
    });
    expect(result.report.splits.holdout.pairedScores).toMatchObject({
      deltaPoints: 0,
      possiblePoints: 2,
    });
    manifest.sources[1]!.family = manifest.sources[0]!.family;
    expect(runReplay(input())).toMatchObject({ ok: false, error: { code: "case-leakage" } });
  });
  it("accepts equivalent canonical JSON and rejects undeclared provenance fields", () => {
    const { manifest } = fixture();
    const pin = manifestDigest(manifest);
    const reordered = Object.fromEntries(Object.entries(manifest).reverse());
    expect(loadCaseManifest(JSON.stringify(reordered, null, 2), pin).ok).toBe(true);
    const unknownFormat = { ...manifest, extraTrainingSources: ["a"] };
    expect(
      loadCaseManifest(JSON.stringify(unknownFormat), manifestDigest(unknownFormat)),
    ).toMatchObject({
      ok: false,
      error: { code: "invalid-manifest" },
    });
  });
  it("reports unknown duration when no case has a measured review", () => {
    const { manifest, input } = fixture();
    for (const c of manifest.cases) delete c.humanReviewMs;
    const r = runReplay(input());
    expect(r.ok && r.report.humanReviewMs).toEqual({ measured: 0, missing: 3, total: null });
  });
  it("refuses a changed pin and ambiguous case identity", () => {
    const { manifest, input } = fixture();
    const old = input();
    manifest.cases[0]!.humanReviewMs = 123;
    expect(runReplay({ ...input(), manifestDigest: old.manifestDigest })).toMatchObject({
      ok: false,
      error: { code: "manifest-pin-mismatch" },
    });
    manifest.cases.push(manifest.cases[0]!);
    expect(loadCaseManifest(JSON.stringify(manifest), manifestDigest(manifest))).toMatchObject({
      ok: false,
      error: { code: "invalid-manifest" },
    });
  });
  it("rejects leaked IDs, related families, aliased content and restricted sources", () => {
    for (const field of ["trainingSources", "promptSources"] as const) {
      for (const leak of ["id", "family", "content", "restricted"]) {
        const { manifest, input } = fixture();
        const source = manifest.sources[3]!;
        manifest[field] = [leak === "id" ? "a" : "ref"];
        if (leak === "family") source.family = "a";
        if (leak === "content") source.contentDigest = requestDigest("a");
        if (leak === "restricted") source.classification = "restricted";
        expect(runReplay(input())).toMatchObject({
          ok: false,
          error: { code: leak === "restricted" ? "restricted-source" : "case-leakage" },
        });
      }
    }
  });
  it("returns the exact failed lookup without borrowing the baseline recording", () => {
    const { entries, input } = fixture();
    const missing = entries[3]!;
    expect(runReplay(input(entries.filter((e) => e !== missing)))).toEqual({
      ok: false,
      error: {
        code: "missing-cassette",
        variant: "candidate",
        caseId: "a",
        index: 1,
        key: missing.key,
      },
    });
    expect(loadCassettes(JSON.stringify([...entries, missing]))).toMatchObject({
      ok: false,
      error: { code: "invalid-cassette" },
    });
  });
  it("binds model, messages, schema, config and tool responses to the next request", () => {
    const { input, entries } = fixture();
    const opts = input();
    const variant: Variant = "candidate";
    const call = opts.candidate.calls.a![1]!;
    for (const changed of [
      { ...call, model: "other" },
      { ...call, payload: { messages: [] } },
      { ...call, toolSchema: {} },
    ]) {
      const candidate = {
        ...opts.candidate,
        calls: { ...opts.candidate.calls, a: [opts.candidate.calls.a![0]!, changed] },
      };
      expect(runReplay({ ...opts, candidate })).toMatchObject({
        ok: false,
        error: { code: "missing-cassette", variant, index: 1 },
      });
    }
    expect(
      runReplay({ ...opts, candidate: { ...opts.candidate, configDigest: requestDigest("v3") } }),
    ).toMatchObject({ ok: false, error: { code: "missing-cassette", variant, index: 0 } });
    expect(
      runReplay(input(entries.map((e, i) => (i === 2 ? { ...e, response: "changed" } : e)))),
    ).toMatchObject({ ok: false, error: { code: "missing-cassette", variant, index: 1 } });
  });
});
