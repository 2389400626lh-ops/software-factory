import { expect, it } from "vitest";
import { scriptedEffectors } from "../src/index.ts";
import { owner, setup } from "./fixture.ts";

for (const scenario of ["non-retryable", "retry limit", "deadline"] as const) {
  it(`reconciles a merge under its original key after restart (${scenario})`, async () => {
    const retryable = scenario !== "non-retryable";
    const effectors = scriptedEffectors();
    const merge = effectors.find((e) => e.name === "github.merge_pull_request")!;
    const apply = merge.apply.bind(merge);
    const keys: string[] = [];
    let reconciled = false;
    merge.apply = async (req, signal) => {
      keys.push(req.idempotencyKey);
      if (reconciled) return apply(req, signal);
      return {
        ok: false,
        retryable,
        error: { code: "outcome_unknown", message: "Merge reply pending" },
      };
    };
    const options = { effectors, effectRetries: { max: 2, backoffMs: 1000 } };
    const first = await setup(options);
    const id = await first.submit();
    await first.drain();
    expect((await first.decide(id, "approve")).ok).toBe(true);
    await first.drain();
    if (retryable) {
      first.clock.now += scenario === "deadline" ? 3_600_001 : 1000;
      await first.drain();
    }
    expect(keys).toHaveLength(scenario === "retry limit" ? 2 : 1);
    const key = keys[0]!;
    const next = await setup({
      ...options,
      store: first.store,
      blobs: first.blobs,
      clock: first.clock,
    });
    expect((await next.view(id)).current).toMatchObject({
      kind: "blocked",
      reason: "outcome_unknown",
      effect: key,
    });
    reconciled = true;
    expect(
      (await next.coordinator.act(id, { kind: "retry", effect: key }, owner, "reconcile-merge")).ok,
    ).toBe(true);
    await next.drain();
    expect((await next.view(id)).effects[key]?.status).toBe("succeeded");
    expect(new Set(keys)).toEqual(new Set([key]));
    expect((await next.checkLog()).matches).toBe(true);
  });
}
