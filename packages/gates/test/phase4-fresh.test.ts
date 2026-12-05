import { expect, it, vi } from "vitest";
import { createMemoryGateCache, resolveGate, runGatePass } from "../src/index.ts";
import { fail, fakeEvaluator, fakeVerifier, harness, pass } from "./support.ts";

it("fresh confirmation bypasses both cache operations and preserves the ordinary cached outcome", async () => {
  const cache = createMemoryGateCache();
  const get = vi.spyOn(cache, "get");
  const set = vi.spyOn(cache, "set");
  const evaluator = fakeEvaluator("builtin.bench_compare", "execution", [
    pass(),
    fail("fresh regression"),
  ]);
  const verifier = vi.fn(fakeVerifier().provider);
  const h = harness([evaluator], { cache, verifier });
  const resolved = await resolveGate("bench", {
    kind: "builtin.bench_compare",
    enforcement: "hard_mandatory",
  });
  if (!resolved.ok) throw new Error(resolved.error.message);
  const ordinary = resolved.gate;
  for (const [gate, outcome] of [
    [ordinary, "satisfied"],
    [{ ...ordinary, fresh: true }, "failed"],
    [ordinary, "satisfied"],
  ] as const) {
    expect(await runGatePass(h.input([gate]), h.deps)).toMatchObject({
      ok: true,
      summary: { outcome },
    });
  }
  expect(get).toHaveBeenCalledTimes(2);
  expect(set).toHaveBeenCalledTimes(1);
  expect(verifier).toHaveBeenCalledTimes(2);
  expect(verifier.mock.calls[1]?.[1].fresh).toBe(true);
  expect(evaluator.calls[1]?.fresh).toBe(true);
});

it("resolves a fresh benchmark and propagates a whole-pass fresh override", async () => {
  const fresh = await resolveGate("confirm", {
    kind: "builtin.bench_compare",
    enforcement: "hard_mandatory",
    fresh_measurements: true,
  });
  expect(fresh).toMatchObject({ ok: true, gate: { fresh: true } });
  const cache = createMemoryGateCache();
  const evaluator = fakeEvaluator("command", "static", [pass()]);
  const h = harness([evaluator], { cache });
  const resolved = await resolveGate("check", {
    kind: "command",
    run: "true",
    enforcement: "hard_mandatory",
  });
  if (!resolved.ok) throw new Error(resolved.error.message);
  expect(await runGatePass({ ...h.input([resolved.gate]), fresh: true }, h.deps)).toMatchObject({
    ok: true,
    summary: { outcome: "satisfied" },
  });
  expect(cache.size).toBe(0);
  expect(evaluator.calls[0]?.fresh).toBe(true);
});
