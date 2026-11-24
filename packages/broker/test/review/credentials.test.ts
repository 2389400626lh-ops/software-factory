import { expect, it } from "vitest";
import {
  createUpstreamTokenSource,
  keyResolver,
  requiredConnections,
  secret,
} from "../../src/index.ts";
import { verifyUpstreamAccessToken } from "../../src/testing/index.ts";
import { BOT, BROKER_CLIENT, createWorld, TRACKER, UPSTREAM_AS } from "../support.ts";

// REVIEW P0-14b: GW-02
it("consults current authorization state when validating an active upstream credential", async () => {
  const world = await createWorld();
  const run = await world.startRun();
  const issued = await world.exchange(run.token);
  expect(issued.status).toBe(200);
  const credential = String(issued.body.access_token);
  let checked = false;
  const verifier = {
    issuer: UPSTREAM_AS,
    audience: TRACKER,
    keys: keyResolver({ jwks: world.as.jwks() }),
    now: world.now(),
    isActive(token: string) {
      checked = true;
      return world.as.isActive(token);
    },
  };
  expect((await verifyUpstreamAccessToken(credential, verifier)).ok).toBe(true);
  expect(checked).toBe(true);
});

// REVIEW P0-14b: GW-03
it("accounts for every live issuance across an early refresh and run teardown", async () => {
  const world = await createWorld({ accessTokenTtlSeconds: 60 });
  const run = await world.startRun();
  expect((await world.exchange(run.token)).status).toBe(200);
  world.advance(50);
  expect((await world.exchange(run.token)).status).toBe(200);
  await world.broker.endRun(run.claims.run_id);
  expect(world.as.stats.issued).toHaveLength(2);
  expect(world.as.stats.revocations).toBe(2);
});

// REVIEW P0-14b: GW-04
it("finishes outstanding revocations when teardown is retried after recovery", async () => {
  const world = await createWorld();
  const run = await world.startRun();
  expect((await world.exchange(run.token)).status).toBe(200);
  world.setUpstreamDown(true);
  expect((await world.broker.endRun(run.claims.run_id)).failed).toBe(1);
  world.setUpstreamDown(false);
  await world.broker.endRun(run.claims.run_id);
  expect(world.as.stats.revocations).toBe(1);
});

// REVIEW P0-14b: GW-05
it("rejects a token response with a present but incorrectly typed scope", async () => {
  const world = await createWorld();
  world.setUpstreamTokenResponse({
    scope: [],
    access_token: "test-token-scope",
    token_type: "Bearer",
    expires_in: 60,
  });
  const run = await world.startRun();
  expect((await world.exchange(run.token)).status).toBeGreaterThanOrEqual(400);
});

// REVIEW P0-14b: GW-06
it("keeps provider diagnostic strings out of error details passed to the audit sink", async () => {
  const world = await createWorld();
  const marker = "provider-diagnostic-marker";
  const source = createUpstreamTokenSource({
    vault: world.vault,
    clientKey: world.keys.broker,
    now: world.now,
    fetch: (async (_url: string | URL | Request, _init?: RequestInit) =>
      Response.json({ error: marker }, { status: 502 })) as typeof fetch,
  });
  const result = await source.get({
    runId: "review",
    resource: {
      resource: TRACKER,
      issuer: UPSTREAM_AS,
      tokenEndpoint: UPSTREAM_AS,
      clientId: BROKER_CLIENT,
    },
    subject: BOT,
    scopes: ["issues:read"],
  });
  expect(result.ok).toBe(false);
  if (!result.ok) expect(result.error.detail).not.toContain(marker);
});

// REVIEW P0-14b: GW-07
// Adapted for the fix: `run.start` now carries the scopes the profile needs on
// each resource (the review said this assertion would need the new input).
it("blocks run start when the stored grant lacks a scope required by the profile", async () => {
  const world = await createWorld({
    connections: [{ subject: BOT, resource: TRACKER, scopes: [] }],
  });
  const run = await world.mint();
  const start = await world.broker.startRun({
    id: run.claims.run_id,
    jti: run.claims.jti,
    exp: run.claims.exp,
    actor: BOT,
    resources: requiredConnections(run.claims.allowed),
  });
  expect(start.status).toBe("needs_connection");
});

// REVIEW P0-14b: GW-08
it("revalidates cached scope after a connection is replaced with a narrower grant", async () => {
  const world = await createWorld();
  const run = await world.startRun();
  expect((await world.exchange(run.token)).status).toBe(200);
  const scopes = ["issues:write"];
  const replacement = world.as.issueGrant({
    subject: BOT,
    resource: TRACKER,
    clientId: BROKER_CLIENT,
    scopes,
  });
  await world.broker.connect(
    { issuer: UPSTREAM_AS, subject: BOT, resource: TRACKER },
    { refreshToken: secret(replacement), scopes },
  );
  expect((await world.exchange(run.token)).status).toBeGreaterThanOrEqual(400);
});

// REVIEW P0-14b: GW-09
it("discards an ended run's queued refresh before spending another provider call", async () => {
  const world = await createWorld();
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let refreshes = 0;
  const source = createUpstreamTokenSource({
    vault: world.vault,
    clientKey: world.keys.broker,
    now: world.now,
    fetch: (async (_url: string | URL | Request, _init?: RequestInit) => {
      refreshes++;
      entered.resolve();
      await release.promise;
      return Response.json({
        access_token: "test-token-queued",
        expires_in: 60,
        token_type: "Bearer",
      });
    }) as typeof fetch,
  });
  const request = {
    subject: BOT,
    resource: {
      resource: TRACKER,
      issuer: UPSTREAM_AS,
      tokenEndpoint: UPSTREAM_AS,
      clientId: BROKER_CLIENT,
    },
    scopes: ["issues:read"],
  };
  const first = source.get({ ...request, runId: "active" });
  await entered.promise;
  const queued = source.get({ ...request, runId: "ended" });
  await source.revokeRun("ended");
  release.resolve();
  expect((await first).ok).toBe(true);
  expect((await queued).ok).toBe(false);
  expect(refreshes).toBe(1);
});
