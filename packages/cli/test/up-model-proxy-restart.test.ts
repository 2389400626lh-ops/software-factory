/**
 * `factory up --serve-workers`'s model proxy across a coordinator restart (ADR-0014, "What a
 * restart keeps"): its spend ledger when damaged or lost (P2-R2d N1), the check of a restored
 * run's recorded spend before it spends (N2), an orderly stop with a request in flight (N3), a
 * saved port that is taken (N4), and a renewal whose expiry can't be written (N8).
 *
 * The proxy runs in this process on loopback, with a fake provider (`fetch`) and fake keys.
 */
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { request } from "node:http";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  type LeaseTokens,
  ledgerMarker,
  MODEL_TOKEN_PERSISTENCE,
  type ModelProxy,
  type ModelProxyOptions,
  type RunSpend,
  startModelProxy,
} from "../src/up-model-proxy.ts";

let dir = "";
let leaseFile = "";
const opened: ModelProxy[] = [];
let blocker: Server | undefined;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "sf-p2-f41-model-"));
  leaseFile = join(dir, "model-leases.json");
});
afterEach(async () => {
  for (const proxy of opened.splice(0)) await proxy.close();
  if (blocker) await new Promise((resolve) => blocker?.close(resolve));
  blocker = undefined;
  rmSync(dir, { recursive: true, force: true });
});

const MODEL = "claude-sonnet-5-5";
/** A run whose one agent stage uses Claude: its lease tokens may call Anthropic. */
const source = {
  runConfig: async () => ({
    limits: {},
    workflow: {
      definition: { spec: { stages: [{ id: "implement", kind: "agent" }] } },
      factoryDefaults: {},
      gates: {},
      agents: {},
    } as never,
  }),
};

/** A fake provider: counts what reaches it, and can hold its answer. */
function provider(usage = { input_tokens: 2, output_tokens: 4 }) {
  let calls = 0;
  let hold: Promise<void> | undefined;
  let arrived: (() => void) | undefined;
  const fetch = (async () => {
    calls += 1;
    arrived?.();
    if (hold) await hold;
    return Response.json({ usage });
  }) as unknown as typeof globalThis.fetch;
  return {
    fetch,
    calls: () => calls,
    /** Holds the next answers until `release`; resolves once one has arrived. */
    holdNext() {
      const gate = Promise.withResolvers<void>();
      const reached = Promise.withResolvers<void>();
      hold = gate.promise;
      arrived = reached.resolve;
      return {
        reached: reached.promise,
        release: () => {
          hold = undefined;
          gate.resolve();
        },
      };
    },
  };
}

function options(over: Partial<ModelProxyOptions> = {}): ModelProxyOptions {
  return {
    env: { ANTHROPIC_API_KEY: "test-token-anthropic" },
    leaseFile,
    maxTokensPerRun: 100,
    live: async () => true,
    ...over,
  };
}

async function start(over: Partial<ModelProxyOptions> = {}) {
  const proxy = await startModelProxy(options(over));
  opened.push(proxy);
  return proxy;
}

/** Closes a proxy this test started (the next one takes over its ledger). */
async function stop(proxy: ModelProxy) {
  opened.splice(opened.indexOf(proxy), 1);
  await proxy.close();
}

const lease = (n: number, runId = "r_1", at = Date.now()) => ({
  id: `mt:${runId}:implement:${n}:g1e${n}`,
  runId,
  leaseId: `${runId}:implement:${n}:g1e${n}`,
  expiresAt: at + 60_000,
  cap: at + 600_000,
});

async function mint(tokens: LeaseTokens, l: ReturnType<typeof lease>) {
  const minted = await tokens.mint(l);
  if (!minted.ok) throw new Error(minted.error.message);
  return minted.value.token;
}

/** A model request asking for `max` output tokens, on a connection of its own. */
function ask(url: string, token: string, max = 10, model = MODEL) {
  return new Promise<{ status: number; body: string }>((resolve, reject) => {
    const req = request(
      `${url}/anthropic/v1/messages`,
      {
        method: "POST",
        agent: false,
        headers: { "x-api-key": token, "content-type": "application/json" },
      },
      (res) => {
        let body = "";
        res.setEncoding("utf8");
        res.on("data", (chunk: string) => {
          body += chunk;
        });
        res.on("end", () => resolve({ status: res.statusCode ?? 0, body }));
      },
    );
    req.on("error", reject);
    req.end(JSON.stringify({ model, max_tokens: max }));
  });
}

/** The input a request is reserved for: its body's size, 3 bytes a token. */
const input = (max: number) =>
  Math.ceil(JSON.stringify({ model: MODEL, max_tokens: max }).length / 3);

const ledger = () =>
  JSON.parse(readFileSync(leaseFile, "utf8")) as {
    port: number;
    runs: { runId: string; reservedTokens: unknown }[];
    leases: { id: string; runId: string; expiresAt: number }[];
  };

// P2-R2d N1: a parse failure became an empty ledger and an invalid account was skipped, so a
// replacement lease of a run with 70 of 100 tokens set aside could spend 70 more.
describe("a spend ledger that can't be trusted", () => {
  /** A run with 70 of its 100 tokens set aside for a request in flight when the process ended. */
  async function interrupted() {
    const before = await start();
    const old = await mint(before.leaseTokens(source), lease(1));
    const reserved = before.registry.reserve("r_1", MODEL, 0, 70, "anthropic", lease(1).id);
    expect(reserved.ok).toBe(true);
    await stop(before);
    return old;
  }

  it("is trusted when it adds up: the run keeps what it set aside", async () => {
    const old = await interrupted();
    const fake = provider();
    const after = await start({ fetch: fake.fetch });
    const replacement = await mint(after.leaseTokens(source), lease(2));
    expect(after.registry.settledTokens("r_1")).toBe(70);
    expect((await ask(after.url, replacement, 70)).status).toBe(402);
    expect((await ask(after.url, old, 70)).status).toBe(402);
    expect(fake.calls()).toBe(0);
  });

  /** What is at the ledger's path: nothing, a directory, or a file's text. */
  const found = () =>
    !existsSync(leaseFile)
      ? "nothing"
      : statSync(leaseFile).isDirectory()
        ? "a directory"
        : readFileSync(leaseFile, "utf8");
  const damage: [string, () => void, RegExp][] = [
    ["cut short", () => writeFileSync(leaseFile, '{"version":2,'), /isn't JSON/],
    [
      "with an account that doesn't add up",
      () => {
        const file = ledger();
        (file.runs[0] as { reservedTokens: unknown }).reservedTokens = "unreadable";
        writeFileSync(leaseFile, JSON.stringify(file));
      },
      /runs\[0\] has a bad reservedTokens/,
    ],
    [
      "with a lease token whose run has no account",
      () => {
        const file = ledger();
        file.runs = [];
        writeFileSync(leaseFile, JSON.stringify(file));
      },
      /leases\[0\] names no run account/,
    ],
    ["gone, though one was kept here", () => unlinkSync(leaseFile), /it is missing/],
    [
      "that can't be read",
      () => {
        unlinkSync(leaseFile);
        mkdirSync(leaseFile);
      },
      /it can't be read/,
    ],
  ];
  for (const [what, harm, problem] of damage)
    it(`${what}: is kept as evidence, and no lease's model token is minted or honored`, async () => {
      const old = await interrupted();
      harm();
      const evidence = found();
      const lines: string[] = [];
      const fake = provider();
      const after = await start({ fetch: fake.fetch, log: (line) => lines.push(line) });
      // A replacement lease isn't minted, and the old token is refused, saying why.
      const minted = await after.leaseTokens(source).mint(lease(2));
      expect(minted.ok).toBe(false);
      expect(minted.ok ? "" : minted.error.message).toContain("damaged");
      const refused = await ask(after.url, old, 70);
      expect(refused.status).toBe(503);
      expect(refused.body).toContain("damaged");
      expect(fake.calls()).toBe(0);
      // Said at the start, with the file, what is wrong, and how to recover.
      const said = lines.find((l) => l.includes("damaged")) ?? "";
      expect(said).toContain(leaseFile);
      expect(said).toMatch(problem);
      expect(said).toContain(ledgerMarker(leaseFile));
      // The evidence is as it was found, through the refusals and the stop, and again after a
      // second start, which refuses as the first did.
      await stop(after);
      const again = await start({ fetch: fake.fetch });
      expect((await again.leaseTokens(source).mint(lease(3))).ok).toBe(false);
      await stop(again);
      expect(found()).toEqual(evidence);
    });

  it("is a first start only where none was kept before", async () => {
    const fake = provider();
    const first = await start({ fetch: fake.fetch });
    expect(existsSync(ledgerMarker(leaseFile))).toBe(true);
    const token = await mint(first.leaseTokens(source), lease(1));
    expect((await ask(first.url, token)).status).toBe(200);
    expect(fake.calls()).toBe(1);
  });
});

// P2-R2d N2: only new mints waited for the run's recorded spend, and a failed check was
// swallowed, so a restored token spent 62 tokens of a run whose events said 90 of 100 were gone.
describe("a run taken back after a restart", () => {
  async function restored() {
    const before = await start();
    const token = await mint(before.leaseTokens(source), lease(1));
    await stop(before);
    return token;
  }

  for (const action of ["restore", "mint"] as const) {
    it(`replaces the shared account scope on ${action} before an old token can spend`, async () => {
      const fake = provider();
      const before = await start({ fetch: fake.fetch });
      // An older build granted the workflow's judge wildcard without checking its policy.
      const workflow = {
        definition: { spec: { stages: [{ id: "work", kind: "agent" }] } },
        factoryDefaults: { model: `anthropic/${MODEL}` },
        agents: {},
        gates: { review: { kind: "llm_judge", model: "anthropic/*" } },
      };
      const legacy = before.leaseTokens({
        runConfig: async () => ({ limits: {}, workflow: workflow as never }),
      });
      const old = await mint(legacy, lease(1));
      expect((await ask(before.url, old, 10, "legacy")).status).toBe(200);
      const checked = Promise.withResolvers<void>();
      const checking = Promise.withResolvers<void>();
      const pinned = {
        async runConfig() {
          return {
            limits: {},
            workflow: {
              ...workflow,
              teamPolicy: { version: 1, digest: `sha256:${"1".repeat(64)}` },
              policy: { allow: { models: [`anthropic/${MODEL}`] } },
            } as never,
          };
        },
      };
      let proxy = before;
      if (action === "restore") {
        await stop(before);
        proxy = await start({
          fetch: fake.fetch,
          spentBy: async () => {
            await checked.promise;
            return { tokens: 20, usd: 0 };
          },
          live: async () => {
            checking.resolve();
            return true;
          },
        });
        proxy.leaseTokens(pinned);
      } else {
        await mint(proxy.leaseTokens(pinned), lease(2));
      }
      const request = ask(proxy.url, old, 10, "legacy");
      if (action === "restore") await checking.promise;
      checked.resolve();
      expect((await request).status).toBe(403);
      expect((await ask(proxy.url, old)).status).toBe(200);
      expect(fake.calls()).toBe(2);
      expect(proxy.registry.runAccount("r_1")).toMatchObject({
        requests: 2,
        tokens: 12,
        models: [`anthropic/${MODEL}`],
      });
    });
  }

  it("spends nothing until its recorded spend is checked, then only what is left", async () => {
    const token = await restored();
    const fake = provider();
    const spend = Promise.withResolvers<RunSpend>();
    const arrived = Promise.withResolvers<void>();
    const after = await start({
      fetch: fake.fetch,
      spentBy: () => spend.promise,
      live: async () => {
        arrived.resolve();
        return true;
      },
    });
    after.leaseTokens(source);
    // The request arrives while the check is held, and waits for it.
    const waiting = ask(after.url, token, 60);
    await arrived.promise;
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(fake.calls()).toBe(0);
    // The run's events say 50 of its 100 tokens are spent: 60 more doesn't fit.
    spend.resolve({ tokens: 50, usd: 0 });
    expect((await waiting).status).toBe(402);
    expect(fake.calls()).toBe(0);
    expect((await ask(after.url, token, 50 - input(10) + 1)).status).toBe(402);
    expect((await ask(after.url, token, 50 - input(10))).status).toBe(200);
    expect(fake.calls()).toBe(1);
  });

  it("is refused while its check fails, says why, and is checked again by its next request", async () => {
    const token = await restored();
    const fake = provider();
    let failing = true;
    const lines: string[] = [];
    const after = await start({
      fetch: fake.fetch,
      log: (line) => lines.push(line),
      spentBy: async () => {
        if (failing) throw new Error("test: the store is busy");
        return { tokens: 0, usd: 0 };
      },
    });
    const tokens = after.leaseTokens(source);
    const refused = await ask(after.url, token);
    expect(refused.status).toBe(503);
    expect(refused.body).toContain("test: the store is busy");
    expect(lines.some((l) => l.includes("test: the store is busy"))).toBe(true);
    // Nor does a new lease of the run get a token meanwhile.
    expect(await tokens.mint(lease(2))).toMatchObject({ ok: false });
    expect(fake.calls()).toBe(0);
    failing = false;
    expect((await ask(after.url, token)).status).toBe(200);
    expect(fake.calls()).toBe(1);
  });

  it("is refused, retryably, before the dispatcher's source is given", async () => {
    const token = await restored();
    const fake = provider();
    const after = await start({ fetch: fake.fetch });
    const refused = await ask(after.url, token);
    expect(refused.status).toBe(503);
    expect(refused.body).toContain("hasn't been checked");
    after.leaseTokens(source);
    expect((await ask(after.url, token)).status).toBe(200);
    expect(fake.calls()).toBe(1);
  });
});

// P2-R2d N3: the stop revoked the leases in memory before the request settled, and the
// settlement then wrote a ledger without any of them.
describe("an orderly stop with a request in flight", () => {
  it("lets it finish, lets nothing new in, and keeps every live lease token", async () => {
    const fake = provider();
    const settled = Promise.withResolvers<void>();
    const before = await start({
      fetch: fake.fetch,
      onUsage: (record) => {
        if (record.outcome === "ok") settled.resolve();
      },
    });
    const tokens = before.leaseTokens(source);
    const busy = await mint(tokens, lease(1));
    // An idle lease of another run.
    const idle = await mint(tokens, lease(1, "r_2"));
    const held = fake.holdNext();
    const answer = ask(before.url, busy).catch(() => ({ status: 0, body: "" }));
    await held.reached;
    const stopping = before.close();
    // Nothing new is let in while it stops.
    const late = await ask(before.url, idle).catch(() => ({ status: 0, body: "" }));
    expect([0, 503]).toContain(late.status);
    held.release();
    await settled.promise;
    await stopping;
    opened.splice(opened.indexOf(before), 1);
    expect(fake.calls()).toBe(1);
    expect(ledger().leases.map((l) => l.id)).toEqual([lease(1).id, lease(1, "r_2").id]);
    // After the restart both original tokens work, and the request's usage stayed charged.
    const after = await start({ fetch: fake.fetch });
    after.leaseTokens(source);
    expect((await ask(after.url, busy)).status).toBe(200);
    expect((await ask(after.url, idle)).status).toBe(200);
    expect(after.registry.settledTokens("r_1")).toBe(6 + 6);
    // The request in flight was answered: the stop waited for it.
    expect((await answer).status).toBe(200);
  });

  it("charges a request it had to cut what was set aside for it", async () => {
    const fake = provider();
    const before = await start({ fetch: fake.fetch, drainMs: 50 });
    const token = await mint(before.leaseTokens(source), lease(1));
    const held = fake.holdNext();
    const answer = ask(before.url, token, 40).catch(() => ({ status: 0, body: "" }));
    await held.reached;
    await stop(before);
    held.release();
    await answer;
    const after = await start({ fetch: fake.fetch });
    after.leaseTokens(source);
    expect(after.registry.settledTokens("r_1")).toBe(input(40) + 40);
    expect(after.registry.liveLeases()).toEqual([lease(1).id]);
  });
});

// P2-R2d N4: a taken port moved the proxy, while running lanes still addressed the old one.
describe("a saved port that is taken at the restart", () => {
  async function occupy(port: number) {
    blocker = createServer();
    await new Promise<void>((resolve, reject) =>
      blocker?.once("error", reject).listen(port, "127.0.0.1", resolve),
    );
  }

  it("refuses the start while a lease token is live, names the port and keeps it", async () => {
    const fake = provider();
    const before = await start({ fetch: fake.fetch });
    // A lane opened before the restart: the proxy's address and the lease's token.
    const lane = { url: before.url, token: await mint(before.leaseTokens(source), lease(1)) };
    const port = Number(new URL(lane.url).port);
    await stop(before);
    await occupy(port);
    await expect(start({ fetch: fake.fetch })).rejects.toThrow(
      new RegExp(`port ${port} .*free port ${port} and start again`),
    );
    expect(ledger().port).toBe(port);
    // The operator frees it: the proxy is back where the lane looks for it.
    await new Promise((resolve) => blocker?.close(resolve));
    blocker = undefined;
    const after = await start({ fetch: fake.fetch });
    after.leaseTokens(source);
    expect(after.url).toBe(lane.url);
    expect((await ask(lane.url, lane.token)).status).toBe(200);
  });

  it("names the port even when a lease's cap is past what a date can show (P2-R2e E5)", async () => {
    const fake = provider();
    const before = await start({ fetch: fake.fetch });
    const huge = { ...lease(1), cap: Number.MAX_SAFE_INTEGER };
    await mint(before.leaseTokens(source), huge);
    const port = Number(new URL(before.url).port);
    await stop(before);
    await occupy(port);
    await expect(start({ fetch: fake.fetch })).rejects.toThrow(
      new RegExp(`port ${port} .*free port ${port} and start again`),
    );
    expect(ledger().port).toBe(port);
  });

  it("listens elsewhere when no lease token from before the restart is live", async () => {
    let clock = Date.now();
    const lines: string[] = [];
    const before = await start({ now: () => clock });
    await mint(before.leaseTokens(source), lease(1, "r_1", clock));
    const port = Number(new URL(before.url).port);
    await stop(before);
    await occupy(port);
    clock += 600_001;
    const after = await start({ now: () => clock, log: (line) => lines.push(line) });
    expect(Number(new URL(after.url).port)).not.toBe(port);
    expect(lines.some((l) => l.includes(`port ${port} is taken`))).toBe(true);
  });
});

// P2-R2d N8: renewal moved the token and answered ok whether or not its new expiry was written.
describe("a renewal whose new expiry can't be written", () => {
  it("fails retryably, moves nothing, and the same renewal succeeds once it can", async () => {
    let clock = Date.now();
    const fake = provider();
    const before = await start({ fetch: fake.fetch, now: () => clock });
    const tokens = before.leaseTokens(source);
    const l = { ...lease(1, "r_1", clock), expiresAt: clock + 2000, cap: clock + 10_000 };
    const token = await mint(tokens, l);
    // The ledger's next version can't be written.
    const temp = `${leaseFile}.${process.pid}.tmp`;
    mkdirSync(temp);
    const failed = await tokens.renew(l.id, clock + 4000);
    expect(failed).toMatchObject({ ok: false, error: { code: MODEL_TOKEN_PERSISTENCE } });
    expect(ledger().leases[0]?.expiresAt).toBe(clock + 2000);
    expect(before.registry.leaseRecord(l.id)?.expiresAt).toBe(clock + 2000);
    // Write access is back: the same renewal, asked again, is kept and answered.
    rmSync(temp, { recursive: true });
    expect(await tokens.renew(l.id, clock + 4000)).toEqual({ ok: true, value: undefined });
    expect(ledger().leases[0]?.expiresAt).toBe(clock + 4000);
    // An immediate restart, then a time between the old expiry and the new one.
    await stop(before);
    clock += 3000;
    const after = await start({ fetch: fake.fetch, now: () => clock });
    after.leaseTokens(source);
    expect(await after.registry.lookup(token)).toMatchObject({ ok: true });
    expect((await ask(after.url, token)).status).toBe(200);
  });
});

// P2-R2e E1: a renewal read the clock three times, so one that began just before the old expiry
// could answer ok for a token that had lapsed meanwhile, and could prune it from the ledger.
describe("a renewal that begins just before the old expiry", () => {
  it("is judged at one instant: answered, kept and moved, and the token works afterwards", async () => {
    const base = Date.now();
    let clock = base;
    let ticking = false;
    // Once ticking, every reading of the clock is a millisecond later than the one before.
    const now = () => (ticking ? clock++ : clock);
    const fake = provider();
    const before = await start({ fetch: fake.fetch, now });
    const tokens = before.leaseTokens(source);
    const l = { ...lease(1, "r_1", base), expiresAt: base + 2000, cap: base + 10_000 };
    const token = await mint(tokens, l);
    clock = base + 1999;
    ticking = true;
    expect(await tokens.renew(l.id, base + 4000)).toEqual({ ok: true, value: undefined });
    ticking = false;
    expect(ledger().leases.map((k) => [k.id, k.expiresAt])).toEqual([[l.id, base + 4000]]);
    expect(await before.registry.lookup(token)).toMatchObject({ ok: true });
    // And across an immediate restart.
    await stop(before);
    const after = await start({ fetch: fake.fetch, now });
    after.leaseTokens(source);
    expect(await after.registry.lookup(token)).toMatchObject({ ok: true });
  });

  it("is refused when it begins at the old expiry", async () => {
    const base = Date.now();
    let clock = base;
    const before = await start({ now: () => clock });
    const tokens = before.leaseTokens(source);
    const l = { ...lease(1, "r_1", base), expiresAt: base + 2000, cap: base + 10_000 };
    await mint(tokens, l);
    clock = base + 2000;
    expect(await tokens.renew(l.id, base + 4000)).toMatchObject({
      ok: false,
      error: { code: "model_token" },
    });
    await stop(before);
  });
});
