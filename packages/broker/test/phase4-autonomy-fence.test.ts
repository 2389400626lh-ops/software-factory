import { describe, expect, it, vi } from "vitest";
import {
  type AutoEffect,
  createAutonomyFence,
  createAutonomyOutcomeJournal,
  type LiveAutoEffect,
} from "../src/autonomy/index.ts";

const hash = (x: string) => `sha256:${x.repeat(64)}`;
const authority = {
  scopeKey: hash("1"),
  epoch: 2,
  transitionId: "promotion",
  transitionSeq: 3,
  globalSwitchGen: 4,
  teamSwitchGen: 5,
  mode: "auto" as const,
  policyDigest: hash("2"),
};
const bindings = [
  { name: "plan", hash: hash("3") },
  { name: "report", hash: hash("4") },
];
const effect: AutoEffect = {
  runId: "r_test",
  stage: { id: "apply", attempt: 1 },
  effect: "tf.apply",
  idempotencyKey: "r_test:apply:1:tf.apply",
  effectEventId: "coord:2",
  approvalEventId: "coord:1",
  inputName: "plan",
  artifactHash: hash("3"),
  approvalId: "a_auto",
  approval: {
    runId: "r_test",
    approvalId: "a_auto",
    bindsTo: bindings,
    authority: { ...authority, shadowPrediction: { wouldAutoApprove: true, vetoes: [] } },
  },
};

function harness() {
  const live: LiveAutoEffect = {
    fence: { ...authority },
    action: "tf.apply",
    riskTier: "medium",
    scopeRiskTier: "medium",
    bindings: structuredClone(bindings),
    teamSwitchActive: false,
    globalSwitchActive: false,
    eligible: true,
  };
  const rows = new Map<string, string>();
  const store = {
    transaction: <R>(
      f: (tx: {
        get: (bucket: "checkpoint", key: string) => Promise<string | undefined>;
        put: (bucket: "checkpoint", key: string, value: string) => Promise<void>;
      }) => Promise<R>,
    ) =>
      f({
        get: async (_, key) => rows.get(key),
        put: async (_, key, value) => {
          rows.set(key, value);
        },
      }),
  };
  const reconcile = vi.fn(
    async (): Promise<{ accepted: false } | { accepted: true; value: string }> => ({
      accepted: false,
    }),
  );
  const submit = vi.fn(async () => "accepted");
  let disconnected = false;
  function broker() {
    return createAutonomyFence<string>({
      settleOnce: createAutonomyOutcomeJournal(store, reconcile),
      withAuthority: async (_effect, work) => {
        if (disconnected) throw Error("offline");
        return work(live, submit);
      },
    });
  }
  return {
    live,
    broker,
    submit,
    reconcile,
    disconnect: () => {
      disconnected = true;
    },
    reconnect: () => {
      disconnected = false;
    },
  };
}
describe("serialized auto submission", () => {
  for (const [field, value] of Object.entries({
    epoch: 1,
    teamSwitchGen: 6,
    globalSwitchGen: 6,
    policyDigest: hash("8"),
    transitionId: "revoked",
    transitionSeq: 4,
    scopeKey: hash("9"),
    mode: "approve",
  })) {
    it(`rejects mismatched ${field} at submission`, async () => {
      const h = harness();
      Object.assign(h.live.fence, { [field]: value });
      expect(await h.broker().submit(effect)).toMatchObject({
        type: "effect.fenced",
        payload: { artifactHash: bindings[0]?.hash, reason: "stale_authority" },
      });
      expect(h.submit).toHaveBeenCalledTimes(0);
    });
  }
  it("fences an already leased auto-approved effect after a switch and retains its exact fallback on retry", async () => {
    const h = harness();
    const workerLease = structuredClone(effect); // The leased worker receives the immutable outbox job.
    h.live.teamSwitchActive = true;
    h.live.fence.teamSwitchGen++;
    const result = await h.broker().submit(workerLease);
    expect(result).toMatchObject({
      type: "effect.fenced",
      bindsTo: bindings,
      payload: { artifactHash: bindings[0]?.hash, approvalId: "a_auto" },
    });
    h.live.teamSwitchActive = false;
    expect(await h.broker().submit(workerLease)).toEqual(result);
    expect(h.submit).toHaveBeenCalledTimes(0);
  });
  for (const [label, change] of Object.entries({
    high: (l: LiveAutoEffect) => {
      l.scopeRiskTier = l.riskTier = "high";
    },
    reclassified: (l: LiveAutoEffect) => {
      l.riskTier = "low";
    },
    action: (l: LiveAutoEffect) => {
      l.action = "tf.destroy";
    },
    secondary: (l: LiveAutoEffect) => {
      l.bindings[1] = { name: "report", hash: hash("8") };
    },
    primary: (l: LiveAutoEffect) => {
      l.bindings[0] = { name: "plan", hash: hash("8") };
    },
    missing: (l: LiveAutoEffect) => {
      l.bindings.pop();
    },
    duplicate: (l: LiveAutoEffect) => {
      l.bindings = [...bindings.slice(0, 1), ...bindings.slice(0, 1)];
    },
    ineligible: (l: LiveAutoEffect) => {
      l.eligible = false;
    },
    global: (l: LiveAutoEffect) => {
      l.globalSwitchActive = true;
    },
  })) {
    it(`denies ${label} without submission`, async () => {
      const h = harness();
      change(h.live);
      expect(await h.broker().submit(effect)).toMatchObject({
        type: "effect.fenced",
        bindsTo: bindings,
        payload: { artifactHash: bindings[0]?.hash },
      });
      expect(h.submit).toHaveBeenCalledTimes(0);
    });
  }
  it("uses the authorized hash for fallback if the queued primary hash changed", async () => {
    const h = harness();
    expect(await h.broker().submit({ ...effect, artifactHash: hash("7") })).toMatchObject({
      type: "effect.fenced",
      payload: { artifactHash: effect.artifactHash },
    });
    expect(h.submit).toHaveBeenCalledTimes(0);
  });
  it("persists disconnected denial across broker restart and reconnection", async () => {
    const h = harness();
    h.disconnect();
    const r = await h.broker().submit(effect);
    expect(r).toMatchObject({
      type: "effect.fenced",
      payload: { reason: "authority_unavailable", artifactHash: bindings[0]?.hash },
    });
    h.reconnect();
    expect(await h.broker().submit(effect)).toEqual(r);
    expect(h.submit).toHaveBeenCalledTimes(0);
  });
  it("submits identical named hashes once regardless of presentation order", async () => {
    const h = harness();
    h.live.bindings.reverse();
    expect(await h.broker().submit(effect)).toEqual({
      type: "effect.submitted",
      value: "accepted",
    });
    await h.broker().submit(effect);
    expect(h.submit).toHaveBeenCalledTimes(1);
  });
  it("reconciles ambiguous external acceptance before a later kill can reopen approval", async () => {
    const h = harness();
    h.submit.mockRejectedValueOnce(Error("lost response"));
    await expect(h.broker().submit(effect)).rejects.toThrow("lost response");
    h.live.globalSwitchActive = true;
    h.reconcile.mockResolvedValueOnce({ accepted: true, value: "previous acceptance" });
    expect(await h.broker().submit(effect)).toEqual({
      type: "effect.submitted",
      value: "previous acceptance",
    });
    expect(h.submit).toHaveBeenCalledTimes(1);
  });
});
