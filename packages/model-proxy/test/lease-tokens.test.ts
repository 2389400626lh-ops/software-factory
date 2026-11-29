// Lease tokens (ADR-0014, ADR-0018): one model-proxy token per lease, named by the coordinator's
// id for it (`mt:<leaseId>`), lapsing with the lease, checked against the live lease table on
// every request, and revocable by its id before its mint has answered.
import { describe, expect, it } from "vitest";
import {
  createModelProxy,
  type LeaseTokenGrant,
  RunRegistry,
  type UsageRecord,
} from "../src/index.ts";

// Fake values only. Nothing here is a real credential.
const UPSTREAM = { baseUrl: "https://provider.test", apiKey: "test-key-provider-0001" };

function lease(over: Partial<LeaseTokenGrant> = {}): LeaseTokenGrant {
  const leaseId = over.leaseId ?? "r_1:implement:1:g1e1";
  return {
    id: `mt:${leaseId}`,
    leaseId,
    runId: "r_1",
    providers: ["openai"],
    models: ["test-model"],
    budget: { maxTokens: 1000 },
    expiresAt: 10_000,
    cap: 50_000,
    ...over,
  };
}

function harness(live?: (lease: { runId: string; leaseId: string }) => boolean | Promise<boolean>) {
  const clock = { now: 1 };
  let dispatched = 0;
  const records: UsageRecord[] = [];
  const registry = new RunRegistry({ now: () => clock.now });
  const handler = createModelProxy({
    registry,
    upstreams: { openai: UPSTREAM },
    now: () => clock.now,
    onUsage: (record) => records.push(record),
    ...(live ? { live } : {}),
    fetch: (async () => {
      dispatched += 1;
      return Response.json({ usage: { prompt_tokens: 10, completion_tokens: 20 } });
    }) as unknown as typeof fetch,
  });
  return { clock, registry, records, handler, dispatched: () => dispatched };
}

const chat = (token: string) =>
  new Request("https://proxy.test/openai/v1/chat/completions", {
    method: "POST",
    headers: { authorization: `Bearer ${token}` },
    body: JSON.stringify({ model: "test-model", max_tokens: 50, messages: [] }),
  });

describe("lease tokens", () => {
  it("serve a live lease, and name it on lookup", async () => {
    const h = harness();
    const token = await h.registry.issueLease(lease());
    expect(token).toMatch(/^sfrun_[a-f0-9]{64}$/);
    expect(await h.registry.lookup(token)).toMatchObject({
      ok: true,
      runId: "r_1",
      lease: { id: "mt:r_1:implement:1:g1e1", leaseId: "r_1:implement:1:g1e1" },
    });
    expect((await h.handler(chat(token))).status).toBe(200);
    expect(h.registry.liveLeases()).toEqual(["mt:r_1:implement:1:g1e1"]);
  });

  it("are asked about on every request, and a lease the table doesn't hold is refused", async () => {
    const asked: string[] = [];
    let live = true;
    const h = harness(({ leaseId }) => {
      asked.push(leaseId);
      return live;
    });
    const token = await h.registry.issueLease(lease());
    expect((await h.handler(chat(token))).status).toBe(200);
    live = false;
    expect((await h.handler(chat(token))).status).toBe(401);
    expect(asked).toEqual(["r_1:implement:1:g1e1", "r_1:implement:1:g1e1"]);
    expect(h.dispatched()).toBe(1);
    expect(h.records.at(-1)).toMatchObject({ outcome: "refused_auth", status: 401 });
  });

  it("refuse a request when the lease table can't be read", async () => {
    const h = harness(() => {
      throw new Error("the store is closed");
    });
    const token = await h.registry.issueLease(lease());
    expect((await h.handler(chat(token))).status).toBe(401);
    expect(h.dispatched()).toBe(0);
  });

  it("are refused when revoked while the live check ran, before anything is sent", async () => {
    let registry: RunRegistry | undefined;
    const h = harness(async () => {
      registry?.revokeLease("mt:r_1:implement:1:g1e1");
      return true;
    });
    registry = h.registry;
    const token = await h.registry.issueLease(lease());
    expect((await h.handler(chat(token))).status).toBe(401);
    expect(h.dispatched()).toBe(0);
  });

  it("lapse at the lease's expiry, move later only with a renewal, and never past the cap", async () => {
    const h = harness();
    const token = await h.registry.issueLease(lease({ expiresAt: 10_000, cap: 20_000 }));
    expect(h.registry.renewLease("mt:r_1:implement:1:g1e1", 5_000)).toBe(true);
    h.clock.now = 9_999;
    expect((await h.registry.lookup(token)).ok).toBe(true);
    expect(h.registry.renewLease("mt:r_1:implement:1:g1e1", 30_000)).toBe(true);
    h.clock.now = 19_999;
    expect((await h.registry.lookup(token)).ok).toBe(true);
    h.clock.now = 20_000;
    expect(await h.registry.lookup(token)).toMatchObject({ ok: false, reason: "expired" });
    expect((await h.handler(chat(token))).status).toBe(401);
    // A renewal after the lapse revives nothing.
    expect(h.registry.renewLease("mt:r_1:implement:1:g1e1", 20_000)).toBe(false);
    expect(h.registry.liveLeases()).toEqual([]);
  });

  it("are revoked by id, and a mint under a revoked id mints nothing", async () => {
    const h = harness();
    const token = await h.registry.issueLease(lease());
    expect(h.registry.revokeLease("mt:r_1:implement:1:g1e1")).toBe(true);
    expect(await h.registry.lookup(token)).toMatchObject({ ok: false });
    expect((await h.handler(chat(token))).status).toBe(401);
    await expect(h.registry.issueLease(lease())).rejects.toThrow(/revoked/);
    // A revocation that arrives before its mint (the coordinator never saw the mint answer).
    expect(h.registry.revokeLease("mt:r_1:implement:2:g1e2")).toBe(false);
    await expect(h.registry.issueLease(lease({ leaseId: "r_1:implement:2:g1e2" }))).rejects.toThrow(
      /revoked/,
    );
  });

  it("a revocation that lands while the token is being minted still kills it", async () => {
    const h = harness();
    const minting = h.registry.issueLease(lease());
    expect(h.registry.revokeLease("mt:r_1:implement:1:g1e1")).toBe(true);
    await expect(minting).rejects.toThrow(/revoked/);
    expect(h.registry.liveLeases()).toEqual([]);
  });

  it("are minted once per id: the secret isn't kept, so a second mint is refused", async () => {
    const h = harness();
    await h.registry.issueLease(lease());
    await expect(h.registry.issueLease(lease())).rejects.toThrow(/already minted/);
  });

  it("share their run's budget: a reclaimed attempt doesn't start over at the full limit", async () => {
    const h = harness();
    // One request reserves 19 input tokens and its 50 output, and is charged the 30 it reports:
    // room for the first, not for a second after it.
    const budget = { maxTokens: 80 };
    const first = await h.registry.issueLease(lease({ budget }));
    expect((await h.handler(chat(first))).status).toBe(200);
    h.registry.revokeLease("mt:r_1:implement:1:g1e1");
    const second = await h.registry.issueLease(
      lease({ leaseId: "r_1:implement:1:g1e2", budget: { maxTokens: 1_000_000 } }),
    );
    expect((await h.handler(chat(second))).status).toBe(402);
    expect(h.registry.summary("r_1")).toMatchObject({ tokens: 30, requests: 1 });
  });

  it("don't mix with a run's Phase 1 token", async () => {
    const h = harness();
    await h.registry.issue({
      runId: "r_1",
      providers: ["openai"],
      models: ["test-model"],
      budget: { maxTokens: 1000 },
      expiresAt: 10_000,
    });
    await expect(h.registry.issueLease(lease())).rejects.toThrow(/run token/);
  });

  it("are recognized again by a restarted proxy from their record, which holds no secret", async () => {
    const before = harness();
    const token = await before.registry.issueLease(lease({ expiresAt: 10_000, cap: 20_000 }));
    const record = before.registry.leaseRecord("mt:r_1:implement:1:g1e1");
    const account = before.registry.runAccount("r_1");
    expect(record).toMatchObject({ id: "mt:r_1:implement:1:g1e1", runId: "r_1", cap: 20_000 });
    expect(JSON.stringify(record)).not.toContain(token);
    expect(JSON.stringify(account)).not.toContain(token);
    const after = harness();
    // A lease token spends from its run's account, so the account comes back first.
    expect(after.registry.restoreLease(record as NonNullable<typeof record>)).toBe(false);
    expect(after.registry.restoreRun(account as NonNullable<typeof account>)).toBe(true);
    expect(after.registry.restoreLease(record as NonNullable<typeof record>)).toBe(true);
    expect(await after.registry.lookup(token)).toMatchObject({ ok: true, runId: "r_1" });
    expect((await after.handler(chat(token))).status).toBe(200);
    expect(after.registry.renewLease("mt:r_1:implement:1:g1e1", 15_000)).toBe(true);
    // Held once: a second restore of the same id, or one of a revoked id, is refused.
    expect(after.registry.restoreLease(record as NonNullable<typeof record>)).toBe(false);
    after.registry.revokeLease("mt:r_1:implement:1:g1e1");
    expect(after.registry.restoreLease(record as NonNullable<typeof record>)).toBe(false);
    expect((await after.handler(chat(token))).status).toBe(401);
    // A record whose lease lapsed while the proxy was down is not restored.
    const late = harness();
    late.clock.now = 10_000;
    expect(late.registry.restoreRun(account as NonNullable<typeof account>)).toBe(true);
    expect(late.registry.restoreLease(record as NonNullable<typeof record>)).toBe(false);
  });

  it("refuse a grant that expires past its cap", async () => {
    const h = harness();
    await expect(h.registry.issueLease(lease({ expiresAt: 60_000, cap: 50_000 }))).rejects.toThrow(
      /within its cap/,
    );
  });
});

// P2-R2a H6: restoring a lease token used to restore the allowance it was minted with, so a run
// that had spent 70 of 100 tokens could spend 70 more after a restart.
describe("a run's spend across a proxy restart", () => {
  const MODEL = "test-model";
  const used = (input: number, output: number) => ({
    inputTokens: input,
    outputTokens: output,
    cacheTokens: 0,
  });
  // $1 per input token, $2 per output token: dollar sums are easy to read.
  const prices = { [MODEL]: { inputUsdPerMTok: 1_000_000, outputUsdPerMTok: 2_000_000 } };
  /** A registry whose accounts are kept (as `factory up` keeps them, in its lease file). */
  function kept(opts: { prices?: typeof prices; keep?: () => boolean } = {}) {
    const clock = { now: 1 };
    const changed: string[] = [];
    const registry = new RunRegistry({
      now: () => clock.now,
      ...(opts.prices ? { prices: opts.prices } : {}),
      onAccount: (runId) => {
        changed.push(runId);
        return opts.keep ? opts.keep() : true;
      },
    });
    return { clock, registry, changed };
  }
  /** What a restarted process gets back: the run's account, then its live lease tokens. */
  function restart(from: RunRegistry, ids: string[], opts: { prices?: typeof prices } = {}) {
    const next = kept(opts);
    const account = from.runAccount("r_1");
    if (!account) throw new Error("no account");
    expect(next.registry.restoreRun(JSON.parse(JSON.stringify(account)))).toBe(true);
    for (const id of ids) {
      const record = from.leaseRecord(id);
      if (!record) throw new Error(`no record for ${id}`);
      expect(next.registry.restoreLease(JSON.parse(JSON.stringify(record)))).toBe(true);
    }
    return next;
  }
  const reserve = (r: RunRegistry, id: string, output: number) =>
    r.reserve("r_1", MODEL, 0, output, "openai", id);

  it("keeps what a run settled: 70 of 100 spent leaves 30, before and after", async () => {
    const before = kept();
    await before.registry.issueLease(lease({ budget: { maxTokens: 100 } }));
    const id = "mt:r_1:implement:1:g1e1";
    const first = reserve(before.registry, id, 70);
    if (!first.ok) throw new Error(first.reason);
    before.registry.settle(first.reservation, MODEL, used(0, 70), "openai");
    expect(reserve(before.registry, id, 70)).toMatchObject({ ok: false, code: "budget" });
    // Every change to the account was handed over to be kept, the reservation before its send.
    expect(before.changed).toEqual(["r_1", "r_1"]);
    const after = restart(before.registry, [id]);
    expect(after.registry.settledTokens("r_1")).toBe(70);
    expect(reserve(after.registry, id, 70)).toMatchObject({ ok: false, code: "budget" });
    expect(reserve(after.registry, id, 31)).toMatchObject({ ok: false, code: "budget" });
    expect(reserve(after.registry, id, 30)).toMatchObject({ ok: true });
  });

  it("gives every lease token of the run one allowance, restored or minted after", async () => {
    const before = kept();
    await before.registry.issueLease(lease({ budget: { maxTokens: 100 } }));
    await before.registry.issueLease(
      lease({ leaseId: "r_1:review:1:g1e2", budget: { maxTokens: 100 } }),
    );
    const a = "mt:r_1:implement:1:g1e1";
    const b = "mt:r_1:review:1:g1e2";
    const spent = reserve(before.registry, a, 40);
    if (!spent.ok) throw new Error(spent.reason);
    before.registry.settle(spent.reservation, MODEL, used(0, 40), "openai");
    const other = reserve(before.registry, b, 30);
    if (!other.ok) throw new Error(other.reason);
    before.registry.settle(other.reservation, MODEL, used(0, 30), "openai");
    const after = restart(before.registry, [a, b]);
    // 30 left between them: one takes it, and then neither, nor a lease minted later, has more.
    expect(reserve(after.registry, b, 31)).toMatchObject({ ok: false, code: "budget" });
    expect(reserve(after.registry, a, 30)).toMatchObject({ ok: true });
    expect(reserve(after.registry, b, 1)).toMatchObject({ ok: false, code: "budget" });
    await after.registry.issueLease(
      lease({ leaseId: "r_1:implement:2:g1e3", budget: { maxTokens: 1_000_000 } }),
    );
    expect(reserve(after.registry, "mt:r_1:implement:2:g1e3", 1)).toMatchObject({
      ok: false,
      code: "budget",
    });
  });

  it("charges a request still in flight at the restart in full: its answer may have been billed", async () => {
    const before = kept();
    await before.registry.issueLease(lease({ budget: { maxTokens: 100 } }));
    const id = "mt:r_1:implement:1:g1e1";
    const settled = reserve(before.registry, id, 20);
    if (!settled.ok) throw new Error(settled.reason);
    before.registry.settle(settled.reservation, MODEL, used(0, 20), "openai");
    // Set aside, sent, and never settled: the process died first.
    expect(reserve(before.registry, id, 50)).toMatchObject({ ok: true });
    expect(before.registry.runAccount("r_1")).toMatchObject({ tokens: 20, reservedTokens: 50 });
    const after = restart(before.registry, [id]);
    expect(after.registry.settledTokens("r_1")).toBe(70);
    expect(reserve(after.registry, id, 31)).toMatchObject({ ok: false, code: "budget" });
    expect(reserve(after.registry, id, 30)).toMatchObject({ ok: true });
  });

  it("keeps a run's dollars as it keeps its tokens", async () => {
    const before = kept({ prices });
    await before.registry.issueLease(lease({ budget: { maxTokens: 10_000, maxUsd: 100 } }));
    const id = "mt:r_1:implement:1:g1e1";
    const first = reserve(before.registry, id, 35);
    if (!first.ok) throw new Error(first.reason);
    // $10 in, $60 out: $70 of $100.
    before.registry.settle(first.reservation, MODEL, used(10, 30), "openai");
    expect(before.registry.settledUsd("r_1")).toBe(70);
    expect(reserve(before.registry, id, 20)).toMatchObject({ ok: false, code: "budget" });
    const after = restart(before.registry, [id], { prices });
    expect(after.registry.settledUsd("r_1")).toBe(70);
    expect(reserve(after.registry, id, 16)).toMatchObject({ ok: false, code: "budget" });
    expect(reserve(after.registry, id, 15)).toMatchObject({ ok: true });
  });

  it("is lowered, never raised, by what the run's recorded events say is left", async () => {
    const before = kept();
    await before.registry.issueLease(lease({ budget: { maxTokens: 100 } }));
    const id = "mt:r_1:implement:1:g1e1";
    const first = reserve(before.registry, id, 20);
    if (!first.ok) throw new Error(first.reason);
    before.registry.settle(first.reservation, MODEL, used(0, 20), "openai");
    const after = restart(before.registry, [id]);
    // The events say only 10 is left: 10 it is.
    after.registry.tightenRun("r_1", { maxTokens: 10 });
    expect(reserve(after.registry, id, 11)).toMatchObject({ ok: false, code: "budget" });
    // They say 500 is left: still 10.
    after.registry.tightenRun("r_1", { maxTokens: 500 });
    expect(reserve(after.registry, id, 10)).toMatchObject({ ok: true });
    expect(reserve(after.registry, id, 1)).toMatchObject({ ok: false, code: "budget" });
  });

  it("refuses a request whose reservation can't be kept, and sends nothing", async () => {
    let keep = true;
    const h = harness();
    const registry = new RunRegistry({ now: () => h.clock.now, onAccount: () => keep });
    let dispatched = 0;
    const handler = createModelProxy({
      registry,
      upstreams: { openai: UPSTREAM },
      now: () => h.clock.now,
      fetch: (async () => {
        dispatched += 1;
        return Response.json({ usage: { prompt_tokens: 10, completion_tokens: 20 } });
      }) as unknown as typeof fetch,
    });
    const token = await registry.issueLease(lease());
    expect((await handler(chat(token))).status).toBe(200);
    keep = false;
    expect((await handler(chat(token))).status).toBe(503);
    expect(dispatched).toBe(1);
    expect(registry.summary("r_1")).toMatchObject({ requests: 1, tokens: 30 });
    expect(registry.runAccount("r_1")).toMatchObject({ reservedTokens: 0 });
  });
});

// P2-R2d N2: a restored run spent before its account was checked against its recorded spend.
describe("a held run", () => {
  it("spends nothing and gets no lease token until it is released", async () => {
    const h = harness();
    const token = await h.registry.issueLease(lease());
    expect(h.registry.holdRun("r_1", "test: not checked yet")).toBe(true);
    expect(h.registry.heldRun("r_1")).toBe("test: not checked yet");
    const refused = await h.handler(chat(token));
    expect(refused.status).toBe(503);
    expect(await refused.text()).toContain("test: not checked yet");
    await expect(h.registry.issueLease(lease({ leaseId: "r_1:implement:1:g1e2" }))).rejects.toThrow(
      "test: not checked yet",
    );
    expect(h.dispatched()).toBe(0);
    expect(h.records.at(-1)).toMatchObject({ outcome: "refused_unavailable", status: 503 });
    h.registry.releaseRun("r_1");
    expect((await h.handler(chat(token))).status).toBe(200);
    expect(h.dispatched()).toBe(1);
    // Only a lease run is held.
    expect(h.registry.holdRun("r_other", "test")).toBe(false);
  });

  it("is held by its caller's `held` before anything is read, and a token it doesn't know is told why", async () => {
    const registry = new RunRegistry({ now: () => 1 });
    let dispatched = 0;
    let reason: string | undefined = "test: waiting for a check";
    const asked: (string | undefined)[] = [];
    const handler = createModelProxy({
      registry,
      upstreams: { openai: UPSTREAM },
      now: () => 1,
      held: async (runId) => {
        asked.push(runId);
        if (runId === undefined) return "test: the ledger is damaged";
        if (reason === "throw") throw new Error("test: the check broke");
        return reason;
      },
      fetch: (async () => {
        dispatched += 1;
        return Response.json({ usage: { prompt_tokens: 1, completion_tokens: 1 } });
      }) as unknown as typeof fetch,
    });
    const token = await registry.issueLease(lease());
    const held = await handler(chat(token));
    expect(held.status).toBe(503);
    expect(await held.text()).toContain("test: waiting for a check");
    reason = "throw";
    const broken = await handler(chat(token));
    expect(broken.status).toBe(503);
    expect(await broken.text()).toContain("test: the check broke");
    const unknown = await handler(chat("sfrun_not-a-token"));
    expect(unknown.status).toBe(503);
    expect(await unknown.text()).toContain("test: the ledger is damaged");
    expect(dispatched).toBe(0);
    reason = undefined;
    expect((await handler(chat(token))).status).toBe(200);
    expect(asked).toEqual(["r_1", "r_1", undefined, "r_1"]);
  });
});

// P2-R2d N8: a renewal is kept before the token moves.
describe("a lease token's renewal, looked at first", () => {
  it("says what the record would be, moves nothing, and refuses what renewLease would", async () => {
    const h = harness();
    await h.registry.issueLease(lease({ expiresAt: 10_000, cap: 20_000 }));
    const id = "mt:r_1:implement:1:g1e1";
    expect(h.registry.leaseRenewal(id, 30_000)).toMatchObject({ id, expiresAt: 20_000 });
    expect(h.registry.leaseRenewal(id, 5_000)).toMatchObject({ expiresAt: 10_000 });
    expect(h.registry.leaseRecord(id)).toMatchObject({ expiresAt: 10_000 });
    h.clock.now = 10_000;
    expect(h.registry.leaseRenewal(id, 15_000)).toBeUndefined();
    expect(h.registry.leaseRenewal("mt:unknown", 15_000)).toBeUndefined();
  });
});

describe("per-attempt stage token cap", () => {
  it("reserves against the stage cap atomically and leaves tokens for the next stage", async () => {
    const { registry, handler } = harness();
    const first = lease({ stageMaxTokens: 100 });
    const token = await registry.issueLease(first);
    const pending = registry.reserve(first.runId, "test-model", 30, 20, "openai", first.id);
    expect(pending.ok).toBe(true);
    expect(registry.reserve(first.runId, "test-model", 30, 21, "openai", first.id)).toMatchObject({
      ok: false,
      code: "budget",
      reason: expect.stringContaining("stage token"),
    });
    if (!pending.ok) throw Error(pending.reason);
    registry.settle(pending.reservation, "test-model", {
      inputTokens: 30,
      outputTokens: 20,
      cacheTokens: 0,
    });
    const refused = await handler(chat(token));
    expect(refused.status).toBe(402);
    expect(await refused.text()).toContain("stage token");
    const later = await registry.issueLease(lease({ leaseId: "r_1:review:1:g1e1" }));
    expect((await handler(chat(later))).status).toBe(200);
  });

  it("reports the run cap when it is lower than the stage cap", async () => {
    const { registry, handler } = harness();
    const token = await registry.issueLease(
      lease({ budget: { maxTokens: 40 }, stageMaxTokens: 100 }),
    );
    const refused = await handler(chat(token));
    expect(refused.status).toBe(402);
    expect(await refused.text()).toContain("run token");
  });

  it("charges outstanding stage reservations on restore", async () => {
    const { registry } = harness();
    const grant = lease({ stageMaxTokens: 60 });
    await registry.issueLease(grant);
    expect(registry.reserve(grant.runId, "test-model", 20, 30, "openai", grant.id).ok).toBe(true);
    const account = registry.runAccount(grant.runId);
    const token = registry.leaseRecord(grant.id);
    if (!account || !token) throw Error("Missing persisted account");
    const restored = new RunRegistry({ now: () => 1 });
    expect(restored.restoreRun(account)).toBe(true);
    expect(restored.restoreLease(token)).toBe(true);
    expect(restored.reserve(grant.runId, "test-model", 10, 1, "openai", grant.id)).toMatchObject({
      ok: false,
      reason: expect.stringContaining("stage token"),
    });
  });
});
