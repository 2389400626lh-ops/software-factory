import { randomBytes } from "node:crypto";
import {
  chmodSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import {
  type AdminCommand,
  type Broker,
  type BrokerLease,
  createFileReplayCache,
  createFileRunStore,
  createLeaseBroker,
  createRunRegistry,
  createSigningKeyRing,
  generateSigningKey,
  keyResolver,
  leaseCap,
  mintRunToken,
  openEncryptedVault,
  publicJwks,
  secret,
  signAdminCommand,
  verifyRunToken,
} from "../src/index.ts";
import {
  BOT,
  BROKER,
  BROKER_CLIENT,
  COORDINATOR,
  createWorld,
  GATEWAY_AUDIENCE,
  GATEWAY_CLIENT,
  holdFirstRefresh,
  READ_ONLY,
  TRACKER,
  UPSTREAM_AS,
} from "./support.ts";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "broker-"));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});
const grant = { issuer: UPSTREAM_AS, subject: BOT, resource: TRACKER };

it("authenticates the encrypted file with the injected Keychain key", async () => {
  const path = join(dir, "vault");
  const key = randomBytes(32);
  const source = { keychain: { getKey: async () => key } };
  const vault = await openEncryptedVault(path, source);
  await vault.put(grant, { refreshToken: secret("test-token-grant"), scopes: ["read"] });
  const bytes = readFileSync(path);
  expect(bytes.includes("test-token-grant")).toBe(false);
  expect(bytes.includes(TRACKER)).toBe(false);
  const legacy = await (await openEncryptedVault(path, source)).get(grant);
  expect(legacy?.refreshToken.expose()).toBe("test-token-grant");
  expect(legacy?.connectedAt).toBeUndefined();
  await expect(
    openEncryptedVault(path, { keychain: { getKey: async () => randomBytes(32) } }),
  ).rejects.toThrow();
  bytes[bytes.length - 1] = (bytes.at(-1) ?? 0) ^ 1;
  writeFileSync(path, bytes);
  await expect(openEncryptedVault(path, source)).rejects.toThrow();
});

it("creates a 0600 file key and rejects permissive or symlinked keys", async () => {
  const keyFile = join(dir, "master");
  const path = join(dir, "vault");
  await openEncryptedVault(path, { keyFile });
  expect(statSync(keyFile).mode & 0o777).toBe(0o600);
  const link = join(dir, "symlink");
  symlinkSync(keyFile, link);
  await expect(openEncryptedVault(path, { keyFile: link })).rejects.toThrow();
  chmodSync(keyFile, 0o644);
  await expect(openEncryptedVault(path, { keyFile })).rejects.toThrow();
});

async function setup(refreshGate?: () => Promise<void>, sharedKeys = false) {
  const world = await createWorld(refreshGate ? { refreshGate } : {});
  const runKeys = createSigningKeyRing(world.keys.coordinator, world.now);
  const adminKey = sharedKeys ? world.keys.coordinator : await generateSigningKey();
  const adminKeys = keyResolver({ jwks: publicJwks(adminKey) });
  const lease: BrokerLease = {
    id: "r:implement:1:g2e1",
    startedAt: world.now(),
    expiresAt: world.now() + 40,
    timeLimitSeconds: 60,
  };
  const input = {
    runId: "r",
    audience: GATEWAY_AUDIENCE,
    issuer: COORDINATOR,
    profile: "profile",
    team: "acme",
    allowed: READ_ONLY,
    now: world.now(),
    ttlSeconds: 86400,
    lease,
  };
  async function restart() {
    return createLeaseBroker({
      issuer: BROKER,
      runIssuer: COORDINATOR,
      runKeys: runKeys.resolve,
      adminKeys,
      replay: createFileReplayCache(join(dir, "replay")),
      gateways: [
        {
          clientId: GATEWAY_CLIENT,
          runTokenAudience: GATEWAY_AUDIENCE,
          keys: keyResolver({ jwks: publicJwks(world.keys.gateway) }),
        },
      ],
      resources: [
        {
          resource: TRACKER,
          issuer: UPSTREAM_AS,
          tokenEndpoint: `${UPSTREAM_AS}/token`,
          revocationEndpoint: `${UPSTREAM_AS}/revoke`,
          clientId: BROKER_CLIENT,
        },
      ],
      clientKey: world.keys.broker,
      now: world.now,
      fetch: (async (url, init) =>
        world.as.fetch(
          url instanceof Request ? new Request(url, init) : new Request(String(url), init),
        )) as typeof fetch,
      vault: await openEncryptedVault(join(dir, "vault"), { keyFile: join(dir, "key") }),
      runs: createRunRegistry(createFileRunStore(join(dir, "runs"))),
    });
  }
  let broker: Broker = await restart();
  const scopes = ["issues:read"];
  await broker.connect(grant, {
    refreshToken: secret(
      world.as.issueGrant({ clientId: BROKER_CLIENT, subject: BOT, resource: TRACKER, scopes }),
    ),
    scopes,
  });
  const minted = await mintRunToken(runKeys.current(), input);
  const start = {
    cmd: "run.start",
    run: {
      id: "r",
      jti: minted.claims.jti,
      exp: minted.claims.exp,
      actor: BOT,
      resources: [{ resource: TRACKER, scopes }],
      lease,
    },
  } as const;
  async function admin(command: AdminCommand, key = adminKey) {
    const token = await signAdminCommand(key, {
      command,
      issuer: COORDINATOR,
      brokerIssuer: BROKER,
      now: world.now(),
    });
    return broker.fetch(
      new Request(`${BROKER}/admin/commands`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}` },
      }),
    );
  }
  expect((await admin(start)).status).toBe(200);
  async function exchange(token = minted.token) {
    return broker.fetch(
      new Request(`${BROKER}/token`, { method: "POST", body: await world.form(token, TRACKER) }),
    );
  }
  return {
    world,
    lease,
    input,
    minted,
    start,
    runKeys,
    adminKey,
    admin,
    exchange,
    restart: async () => {
      broker = await restart();
    },
    post: (request: Request) => broker.fetch(request),
    connectedAt: () => broker.connectedAt(grant),
    end: () => broker.endRun("r"),
  };
}

it("restores rotated grants, active leases, pending revocations and tombstones after restart", async () => {
  const b = await setup();
  const connectedAt = new Date(b.world.now() * 1000).toISOString();
  expect(await b.connectedAt()).toBe(connectedAt);
  const first = await b.exchange();
  expect(first.status).toBe(200);
  const { access_token } = (await first.json()) as { access_token: string };
  await b.restart();
  expect(await b.connectedAt()).toBe(connectedAt);
  expect((await b.exchange()).status).toBe(200);
  const revoked = await b.admin({ cmd: "lease.revoke", run: { id: "r", leaseId: b.lease.id } });
  expect(await revoked.json()).toMatchObject({ revoked: 2, pending: 0 });
  expect(b.world.as.isActive(access_token)).toBe(false);
  await b.restart();
  expect((await b.exchange()).status).toBe(400);
  expect((await b.admin(b.start)).status).toBe(409);
  const lease: BrokerLease = { ...b.lease, id: "r:implement:1:g3e1" };
  const next = await mintRunToken(b.runKeys.current(), { ...b.input, lease });
  expect(
    (await b.admin({ ...b.start, run: { ...b.start.run, jti: next.claims.jti, lease } })).status,
  ).toBe(200);
  expect((await b.exchange(next.token)).status).toBe(200);
  expect(await b.end()).toMatchObject({ revoked: 1, pending: 0 });
  await b.restart();
  expect((await b.exchange(next.token)).status).toBe(400);
});

it("denies cross-purpose signatures and tokens outside the registered cap", async () => {
  const b = await setup();
  const other = await mintRunToken(b.adminKey, { ...b.input, jti: b.minted.claims.jti });
  expect((await b.exchange(other.token)).status).toBe(400);
  expect((await b.admin(b.start, b.runKeys.current())).status).toBe(401);
  expect(b.minted.claims.exp).toBe(b.input.now + 660);
  expect(leaseCap({ id: b.lease.id, startedAt: b.input.now, expiresAt: b.input.now + 40 })).toBe(
    b.input.now + 21600,
  );
  expect(
    (await b.admin({ ...b.start, run: { ...b.start.run, exp: b.minted.claims.exp + 1 } })).status,
  ).toBe(401);
  expect(
    (
      await b.admin({
        cmd: "lease.renew",
        run: { id: "r", leaseId: b.lease.id, expiresAt: b.input.now + 1000 },
      })
    ).status,
  ).toBe(200);
  b.world.advance(659);
  expect((await b.exchange()).status).toBe(200);
  b.world.advance(1);
  expect((await b.exchange()).status).toBe(400);
});

it("checks the lease again when revocation races an upstream refresh", async () => {
  const gate = holdFirstRefresh();
  const b = await setup(gate.gate);
  const request = b.exchange();
  await gate.entered;
  try {
    expect(
      (await b.admin({ cmd: "lease.revoke", run: { id: "r", leaseId: b.lease.id } })).status,
    ).toBe(200);
  } finally {
    gate.release();
  }
  expect((await request).status).toBe(400);
});

it("publishes only live public keys and drops the old signer at the overlap boundary", async () => {
  const b = await setup();
  const next = await generateSigningKey();
  b.runKeys.rotate(next, 10);
  const remote = keyResolver({
    url: `${COORDINATOR}/jwks`,
    rotating: true,
    fetch: async () => Response.json(b.runKeys.jwks()),
  });
  const verify = (token: string) =>
    verifyRunToken(token, {
      keys: remote,
      issuer: COORDINATOR,
      audience: GATEWAY_AUDIENCE,
      now: b.world.now(),
    });
  const fresh = await mintRunToken(b.runKeys.current(), b.input);
  expect(b.runKeys.jwks().keys.map((k) => k.kid)).toEqual([next.kid, b.world.keys.coordinator.kid]);
  expect(b.runKeys.jwks().keys.every((k) => k.d === undefined)).toBe(true);
  b.world.advance(9);
  expect((await verify(b.minted.token)).ok).toBe(true);
  b.world.advance(1);
  expect((await verify(b.minted.token)).ok).toBe(false);
  expect((await verify(fresh.token)).ok).toBe(true);
  expect(b.runKeys.jwks().keys.map((k) => k.kid)).toEqual([next.kid]);
});

it("rejects a replayed gateway assertion after restart", async () => {
  const b = await setup();
  const body = await b.world.form(b.minted.token, TRACKER);
  const request = () => new Request(`${BROKER}/token`, { method: "POST", body });
  expect((await b.post(request())).status).toBe(200);
  await b.restart();
  expect((await b.post(request())).status).toBe(401);
});

it("requires the registered lease generation even with the right run, jti and signer", async () => {
  const b = await setup();
  const token = await mintRunToken(b.runKeys.current(), {
    ...b.input,
    jti: b.minted.claims.jti,
    lease: { ...b.lease, id: "r:implement:1:g3e1" },
  });
  expect((await b.exchange(token.token)).status).toBe(400);
  const { lease: _lease, ...unscoped } = b.input;
  const legacy = await mintRunToken(b.runKeys.current(), {
    ...unscoped,
    jti: b.minted.claims.jti,
    ttlSeconds: 660,
  });
  expect((await b.exchange(legacy.token)).status).toBe(400);
});

it("enforces the persisted lease deadline without a coordinator sweep or revoke", async () => {
  const b = await setup();
  const first = await b.exchange();
  expect(((await first.json()) as { expires_in: number }).expires_in).toBe(40);
  b.world.advance(30);
  const renewal = {
    cmd: "lease.renew",
    run: { id: "r", leaseId: b.lease.id, expiresAt: b.input.now + 65 },
  } as const;
  expect((await b.admin(renewal)).status).toBe(200);
  await b.restart();
  b.world.advance(34);
  expect((await b.exchange()).status).toBe(200);
  b.world.advance(1);
  expect((await b.exchange()).status).toBe(400);
  expect(
    (await b.admin({ ...renewal, run: { ...renewal.run, expiresAt: b.input.now + 90 } })).status,
  ).toBe(409);
});

it("revokes an opaque lease using only the persisted token ID after a restart", async () => {
  const b = await setup();
  const lease = { ...b.lease, id: "opaque/fence/from-coordinator" };
  const next = await mintRunToken(b.runKeys.current(), { ...b.input, lease });
  expect(
    (await b.admin({ ...b.start, run: { ...b.start.run, lease, jti: next.claims.jti } })).status,
  ).toBe(200);
  expect((await b.exchange(next.token)).status).toBe(200);
  await b.restart();
  expect(
    await (await b.admin({ cmd: "lease.revoke_by_token", tokenId: next.claims.jti })).json(),
  ).toMatchObject({ known: true, revoked: 1 });
  expect((await b.exchange(next.token)).status).toBe(400);
  expect((await b.exchange()).status).toBe(200);
});

it("detects overlapping key ids across independent resolvers", async () => {
  await expect(setup(undefined, true)).rejects.toThrow("separate");
});
it("registers another token under a renewed lease without shortening the deadline", async () => {
  const b = await setup();
  const expiresAt = b.input.now + 90;
  expect(
    (await b.admin({ cmd: "lease.renew", run: { id: "r", leaseId: b.lease.id, expiresAt } }))
      .status,
  ).toBe(200);
  const next = await mintRunToken(b.runKeys.current(), b.input);
  expect(
    (await b.admin({ ...b.start, run: { ...b.start.run, jti: next.claims.jti } })).status,
  ).toBe(200);
  b.world.advance(50);
  expect((await b.exchange(next.token)).status).toBe(200);
});
it("prunes durable tombstones after the lease cap and replay window", () => {
  let now = 10;
  const store = createFileRunStore(join(dir, "runs"), () => now);
  const runs = createRunRegistry(store);
  const lease = { id: "lease", startedAt: now, expiresAt: 20, timeLimitSeconds: 200000 };
  runs.register({ runId: "old", jti: "token", exp: 100, lease });
  runs.end("old");
  const upstreamExpiry = leaseCap(lease) + 1000;
  runs.end("pending-revocation", upstreamExpiry);
  now += 86401;
  runs.register({ runId: "active", jti: "t", exp: 300000 });
  expect(store.get("old")?.ended).toBe(true);
  now = leaseCap(lease) + 1;
  runs.register({ runId: "another", jti: "t2", exp: 300000 });
  expect(store.get("old")).toBeUndefined();
  expect(store.get("pending-revocation")?.ended).toBe(true);
  now = upstreamExpiry;
  runs.end("another");
  expect(store.get("pending-revocation")).toBeUndefined();
  expect(store.get("active")?.ended).toBe(false);
});
