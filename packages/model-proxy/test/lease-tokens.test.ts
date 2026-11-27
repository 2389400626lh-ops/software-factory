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
    expect(record).toMatchObject({ id: "mt:r_1:implement:1:g1e1", runId: "r_1", cap: 20_000 });
    expect(JSON.stringify(record)).not.toContain(token);
    const after = harness();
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
    expect(late.registry.restoreLease(record as NonNullable<typeof record>)).toBe(false);
  });

  it("refuse a grant that expires past its cap", async () => {
    const h = harness();
    await expect(h.registry.issueLease(lease({ expiresAt: 60_000, cap: 50_000 }))).rejects.toThrow(
      /within its cap/,
    );
  });
});
