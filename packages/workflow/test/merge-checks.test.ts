import { describe, expect, it, vi } from "vitest";
import type { EffectResult } from "../src/index.ts";
import { type SetupOptions, setup } from "./fixture.ts";

const MERGE = "github.merge_pull_request";
const PENDING: EffectResult = {
  ok: false,
  error: { code: "checks_pending", message: "Required checks still pending (Build, CI)." },
  retryable: true,
};

async function withPendingMerge(options?: SetupOptions) {
  const t = await setup(options);
  t.engine.deps.mergeChecksPollMs = 10_000;
  t.engine.deps.mergeChecksMs = 55_000;
  const effector = t.effectors.find((fx) => fx.name === MERGE);
  if (!effector) throw new Error("Missing merge effector");
  const apply = effector.apply;
  return { ...t, merge: vi.spyOn(effector, "apply"), apply };
}

async function approve(t: Awaited<ReturnType<typeof withPendingMerge>>) {
  const id = await t.submit();
  await t.drain();
  expect((await t.decide(id, "approve")).ok).toBe(true);
  await t.drain();
  return id;
}

describe("required checks before merge", () => {
  it("polls on a fixed interval with the same approved change and succeeds beyond the retry budget", async () => {
    const t = await withPendingMerge();
    t.merge.mockImplementation(t.apply);
    for (let i = 0; i < 4; i++) t.merge.mockResolvedValueOnce(PENDING);
    const id = await approve(t);
    for (let i = 1; i <= 4; i++) {
      expect((await t.view(id)).status).toBe("applying");
      t.clock.now += 9_999;
      await t.drain();
      expect(t.merge).toHaveBeenCalledTimes(i);
      t.clock.now++;
      await t.drain();
      expect(t.merge).toHaveBeenCalledTimes(i + 1);
    }
    expect((await t.view(id)).status).toBe("succeeded");
    const first = t.merge.mock.calls[0]?.[0];
    expect(first?.approval).toBeDefined();
    expect(first?.change?.git.headSha).toBeDefined();
    expect(t.merge.mock.calls.map(([request]) => request)).toEqual(Array(5).fill(first));
    expect((await t.checkLog()).matches).toBe(true);
  });

  it("times out at the deadline and names the checks still pending", async () => {
    const t = await withPendingMerge();
    t.merge.mockResolvedValue(PENDING);
    const id = await approve(t);
    for (let i = 0; i < 5; i++) {
      t.clock.now += 10_000;
      await t.drain();
    }
    t.clock.now += 4_999;
    await t.drain();
    expect((await t.view(id)).status).toBe("applying");
    t.clock.now++;
    await t.drain();
    expect(t.merge).toHaveBeenCalledTimes(6);
    expect(await t.view(id)).toMatchObject({ status: "failed", reason: "effect_failed" });
    expect(
      (await t.events(id)).findLast((e) => e.type === "stage.completed")?.payload,
    ).toMatchObject({
      error: { code: "checks_timeout", message: expect.stringMatching(/timed out.*Build, CI/i) },
    });
    expect((await t.checkLog()).matches).toBe(true);
  });

  it("resumes polling after a restart and keeps the original deadline", async () => {
    const t = await withPendingMerge();
    t.merge.mockResolvedValue(PENDING);
    const id = await approve(t);
    const started = t.clock.now;
    t.clock.now += 10_000;
    await t.drain();
    const restarted = await withPendingMerge({ store: t.store, blobs: t.blobs });
    restarted.merge.mockResolvedValue(PENDING);
    restarted.clock.now = started + 20_000;
    await restarted.drain();
    expect(restarted.merge).toHaveBeenCalledTimes(1);
    expect((await restarted.view(id)).status).toBe("applying");
    restarted.clock.now = started + 60_000;
    await restarted.drain();
    expect(restarted.merge).toHaveBeenCalledTimes(1);
    expect((await restarted.view(id)).status).toBe("failed");
    expect((await restarted.checkLog()).matches).toBe(true);
  });

  it("fails on head movement and leaves the approval bound to the old version", async () => {
    const t = await withPendingMerge();
    t.merge.mockResolvedValueOnce(PENDING).mockResolvedValueOnce({
      ok: false,
      error: { code: "head_moved", message: "A new version requires a new approval." },
      retryable: false,
    });
    const id = await approve(t);
    t.clock.now += 10_000;
    await t.drain();
    const view = await t.view(id);
    expect(view.status).toBe("failed");
    expect(view.merged).toBeUndefined();
    const approval = t.merge.mock.calls[0]?.[0].approval;
    expect(view.approvals[approval?.approvalId ?? ""]).toMatchObject({
      status: "satisfied",
      bindsTo: [{ name: "change", hash: view.artifacts.change?.hash }],
    });
    expect((await t.events(id)).findLast((e) => e.type === "effect.failed")?.payload).toMatchObject(
      {
        error: { code: "head_moved" },
        retryable: false,
      },
    );
  });
});
