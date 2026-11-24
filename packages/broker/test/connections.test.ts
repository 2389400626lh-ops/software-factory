import { describe, expect, it } from "vitest";
import { generateSigningKey, keyResolver, publicJwks, secret } from "../src/index.ts";
import {
  createIntrospectionClient,
  createSimulatedAuthorizationServer,
  verifyUpstreamAccessToken,
} from "../src/testing/index.ts";
import {
  BOT,
  BROKER_CLIENT,
  createWorld,
  holdFirstRefresh,
  READ_ONLY,
  TRACKER,
  UPSTREAM_AS,
  WIKI,
  type World,
} from "./support.ts";

const TRACKER_GRANT = { issuer: UPSTREAM_AS, subject: BOT, resource: TRACKER };

/** Replaces the bot's tracker connection with a grant for exactly these scopes. */
function reconnect(world: World, scopes: string[]) {
  const refreshToken = world.as.issueGrant({
    subject: BOT,
    resource: TRACKER,
    clientId: BROKER_CLIENT,
    scopes,
  });
  return world.broker.connect(TRACKER_GRANT, { refreshToken: secret(refreshToken), scopes });
}

describe("a changed connection takes effect for active runs at once", () => {
  it("stops handing out, and revokes, tokens minted from the grant it replaced", async () => {
    const world = await createWorld();
    const reader = await world.startRun();
    const other = await world.startRun({
      allowed: { wiki: { resource: WIKI, tools: ["search_pages"], scopes: ["pages:read"] } },
    });
    const old = (await world.exchange(reader.token)).body.access_token as string;
    const wiki = (await world.exchange(other.token, WIKI)).body.access_token as string;
    expect(world.as.isActive(old)).toBe(true);

    expect(await reconnect(world, ["issues:write"])).toEqual({
      revoked: 1,
      failed: 0,
      pending: 0,
    });
    // The cached token is dead upstream, not merely forgotten by the broker.
    expect(world.as.isActive(old)).toBe(false);
    const after = await world.exchange(reader.token);
    expect(after.status).toBe(400);
    expect(after.body.error).toBe("invalid_scope");
    // A different connection is untouched.
    expect(world.as.isActive(wiki)).toBe(true);
    expect((await world.exchange(other.token, WIKI)).body.access_token).toBe(wiki);
    expect(world.audit.filter((event) => event.event === "connection.stored").at(-1)).toMatchObject(
      { detail: { retired: { revoked: 1, failed: 0, pending: 0 } } },
    );
  });

  it("keeps serving a run whose scopes the new grant still covers, with a new token", async () => {
    const world = await createWorld();
    const run = await world.startRun();
    const old = (await world.exchange(run.token)).body.access_token as string;
    await reconnect(world, ["issues:read"]);
    const fresh = await world.exchange(run.token);
    expect(fresh.status).toBe(200);
    expect(fresh.body.access_token).not.toBe(old);
    expect(world.as.isActive(old)).toBe(false);
  });

  it("discards a refresh that was in flight when the grant changed, and keeps the new grant", async () => {
    const hold = holdFirstRefresh();
    const world = await createWorld({ refreshGate: hold.gate });
    const run = await world.startRun();
    const pending = world.exchange(run.token);
    await hold.entered;
    const narrowed = world.as.issueGrant({
      subject: BOT,
      resource: TRACKER,
      clientId: BROKER_CLIENT,
      scopes: ["issues:write"],
    });
    const connected = world.broker.connect(TRACKER_GRANT, {
      refreshToken: secret(narrowed),
      scopes: ["issues:write"],
    });
    // connect() invalidates the old grant synchronously, then waits its turn behind the held
    // refresh. Release the refresh only now, so it returns into an already-changed grant.
    hold.release();
    const result = await pending;
    await connected;
    // The token minted under the old grant was never handed out, and was revoked.
    expect(result.status).toBe(503);
    expect(result.body.access_token).toBeUndefined();
    expect(world.as.stats.issued).toHaveLength(1);
    expect(world.as.stats.revocations).toBe(1);
    // The old grant's rotated refresh token did not overwrite the new grant.
    const stored = await world.vault.get(TRACKER_GRANT);
    expect(stored?.refreshToken.expose()).toBe(narrowed);
    expect(stored?.scopes).toEqual(["issues:write"]);
    expect((await world.exchange(run.token)).body.error).toBe("invalid_scope");
  });

  it("a removed connection stops working for a run that was using it", async () => {
    const world = await createWorld();
    const run = await world.startRun();
    const token = (await world.exchange(run.token)).body.access_token as string;
    expect(await world.broker.disconnect(TRACKER_GRANT)).toMatchObject({ revoked: 1, pending: 0 });
    expect(world.as.isActive(token)).toBe(false);
    const after = await world.exchange(run.token);
    expect(after.body.error).toBe("invalid_target");
    expect(world.audit.at(-1)?.reason).toBe("upstream needs_connection");
    expect(await world.broker.preflight(BOT, [{ resource: TRACKER, scopes: [] }])).toEqual([
      { resource: TRACKER, subject: BOT, reason: "needs_connection" },
    ]);
  });

  it("a grant the authorization server rejects takes its other runs' tokens with it", async () => {
    const world = await createWorld();
    const first = await world.startRun();
    const cached = (await world.exchange(first.token)).body.access_token as string;
    // The provider kills the grant behind the broker's back.
    world.setUpstreamTokenResponse({ error: "invalid_grant" }, 400);
    const second = await world.startRun();
    expect((await world.exchange(second.token)).body.error).toBe("invalid_target");
    world.setUpstreamTokenResponse(undefined);
    expect(world.as.isActive(cached)).toBe(false);
    expect((await world.exchange(first.token)).body.error).toBe("invalid_target");
  });
});

describe("teardown accounts for every token", () => {
  it("reports what is still live when revocation fails, and finishes on a later call", async () => {
    const world = await createWorld();
    const run = await world.startRun();
    const token = (await world.exchange(run.token)).body.access_token as string;
    world.setUpstreamDown(true);
    expect(await world.broker.endRun(run.claims.run_id)).toEqual({
      known: true,
      revoked: 0,
      failed: 1,
      pending: 1,
      pendingUntil: world.now() + 120,
    });
    // Ending the run did not wait for the provider: the run is dead regardless.
    expect((await world.exchange(run.token)).status).toBe(400);
    world.setUpstreamDown(false);
    expect(world.as.isActive(token)).toBe(true);
    expect(await world.broker.endRun(run.claims.run_id)).toEqual({
      known: true,
      revoked: 1,
      failed: 0,
      pending: 0,
    });
    expect(world.as.isActive(token)).toBe(false);
    // Nothing is left to do, so a third call does nothing.
    const calls = world.upstreamCalls.length;
    expect(await world.broker.endRun(run.claims.run_id)).toMatchObject({ revoked: 0, pending: 0 });
    expect(world.upstreamCalls.length).toBe(calls);
  });

  it("stops retrying a revocation once the token has expired by itself", async () => {
    const world = await createWorld();
    const run = await world.startRun();
    await world.exchange(run.token);
    world.setUpstreamDown(true);
    expect((await world.broker.endRun(run.claims.run_id)).pending).toBe(1);
    world.setUpstreamDown(false);
    world.advance(121);
    const calls = world.upstreamCalls.length;
    expect(await world.broker.endRun(run.claims.run_id)).toEqual({
      known: true,
      revoked: 0,
      failed: 0,
      pending: 0,
    });
    expect(world.upstreamCalls.length).toBe(calls);
  });

  it("revokes a token replaced by an early refresh, but not one that already expired", async () => {
    const world = await createWorld({ accessTokenTtlSeconds: 60 });
    const run = await world.startRun();
    const first = (await world.exchange(run.token)).body.access_token as string;
    world.advance(50);
    const second = (await world.exchange(run.token)).body.access_token as string;
    // The replaced token is left alone while the run lives: a request may still be using it.
    expect(world.as.isActive(first)).toBe(true);
    expect(await world.broker.endRun(run.claims.run_id)).toMatchObject({ revoked: 2, pending: 0 });
    expect(world.as.isActive(first) || world.as.isActive(second)).toBe(false);

    const later = await world.startRun();
    await world.exchange(later.token);
    world.advance(50);
    await world.exchange(later.token);
    world.advance(20);
    // The first of the two has expired: only the second still needs revoking.
    expect(await world.broker.endRun(later.claims.run_id)).toMatchObject({ revoked: 1 });
  });
});

describe("what the upstream token response may say", () => {
  it("refuses a token that outlives the bound set for its upstream, and revokes it", async () => {
    const world = await createWorld({ accessTokenTtlSeconds: 301 });
    const run = await world.startRun();
    const result = await world.exchange(run.token);
    expect(result.status).toBe(503);
    expect(result.body.access_token).toBeUndefined();
    expect(world.audit.at(-1)?.reason).toBe(
      "upstream unavailable: access token outlives the bound set for this upstream",
    );
    expect(world.as.stats.issued).toHaveLength(1);
    expect(world.as.stats.revocations).toBe(1);

    const allowed = await createWorld({ accessTokenTtlSeconds: 300 });
    expect((await allowed.exchange((await allowed.startRun()).token)).status).toBe(200);
  });

  it("refuses a scope that is present but not a string", async () => {
    const world = await createWorld();
    for (const scope of [[], ["issues:read"], null, 7, { issues: "read" }]) {
      world.setUpstreamTokenResponse({
        scope,
        access_token: "test-token-malformed-scope",
        token_type: "Bearer",
        expires_in: 60,
      });
      const result = await world.exchange((await world.startRun()).token);
      expect(result.body.error).toBe("invalid_scope");
      expect(result.body.access_token).toBeUndefined();
    }
    // An omitted scope still means "as requested" (RFC 6749 §5.1).
    world.setUpstreamTokenResponse({
      access_token: "test-token-no-scope",
      token_type: "Bearer",
      expires_in: 60,
    });
    const omitted = await world.exchange((await world.startRun()).token);
    expect(omitted.body.scope).toBe("issues:read");
  });

  it("keeps whatever a provider puts in its error out of the audit trail", async () => {
    const world = await createWorld();
    const marker = "provider-diagnostic-marker";
    const echoes: [Record<string, unknown>, number, string][] = [
      [{ error: marker, error_description: marker }, 502, "upstream unavailable: http_502"],
      [{ error: `invalid_request ${marker}` }, 400, "upstream unavailable: http_400"],
      [{ error: { nested: marker } }, 500, "upstream unavailable: http_500"],
      // A standard code is a fixed vocabulary, so it is kept. Its description is not.
      [
        { error: "server_error", error_description: marker },
        500,
        "upstream unavailable: http_500 server_error",
      ],
      [{ error: "invalid_scope", error_description: marker }, 400, "upstream scope_rejected"],
    ];
    for (const [body, status, reason] of echoes) {
      world.setUpstreamTokenResponse(body, status);
      const result = await world.exchange((await world.startRun()).token);
      expect(result.status).toBeGreaterThanOrEqual(400);
      expect(JSON.stringify(result.body)).not.toContain(marker);
      expect(world.audit.at(-1)?.reason).toBe(reason);
    }
    expect(JSON.stringify(world.audit)).not.toContain(marker);
  });
});

describe("the resource server sees revocation", () => {
  async function resourceServerWorld() {
    const rsKey = await generateSigningKey();
    const brokerKey = await generateSigningKey();
    let clock = 1_800_000_000;
    const as = await createSimulatedAuthorizationServer({
      issuer: UPSTREAM_AS,
      clients: [{ clientId: BROKER_CLIENT, keys: keyResolver({ jwks: publicJwks(brokerKey) }) }],
      resourceServers: [
        {
          clientId: "rs-tracker",
          keys: keyResolver({ jwks: publicJwks(rsKey) }),
          resource: TRACKER,
        },
      ],
      now: () => clock,
    });
    let down = false;
    const isActive = createIntrospectionClient({
      endpoint: `${UPSTREAM_AS}/introspect`,
      issuer: UPSTREAM_AS,
      clientId: "rs-tracker",
      key: rsKey,
      now: () => clock,
      fetch: (async (input: string | URL | Request, init?: RequestInit) => {
        if (down) throw new TypeError("fetch failed");
        return as.fetch(new Request(String(input), init));
      }) as typeof fetch,
    });
    return {
      as,
      isActive,
      setDown: (value: boolean) => {
        down = value;
      },
      advance: (seconds: number) => {
        clock += seconds;
      },
      now: () => clock,
    };
  }

  it("a token revoked at teardown is refused by a resource server that introspects", async () => {
    const world = await createWorld();
    const run = await world.startRun();
    const token = (await world.exchange(run.token)).body.access_token as string;
    const check = () =>
      verifyUpstreamAccessToken(token, {
        issuer: UPSTREAM_AS,
        audience: TRACKER,
        keys: keyResolver({ jwks: world.as.jwks() }),
        now: world.now(),
        isActive: world.as.isActive,
      });
    expect((await check()).ok).toBe(true);
    await world.broker.endRun(run.claims.run_id);
    // Still validly signed, right audience, 2 minutes of lifetime left: refused.
    const after = await check();
    expect(after.ok).toBe(false);
    if (!after.ok) {
      expect(after.error.reason).toBe("revoked");
      expect(after.error.exp).toBeGreaterThan(world.now());
    }
  });

  it("asks the authorization server on every request and fails closed when it cannot", async () => {
    const world = await resourceServerWorld();
    const refreshToken = world.as.issueGrant({
      clientId: BROKER_CLIENT,
      subject: BOT,
      resource: TRACKER,
      scopes: ["issues:read"],
    });
    expect(refreshToken.startsWith("sim_rt_")).toBe(true);
    // No live token: an unknown or forged one is simply not active.
    expect(await world.isActive("not-a-token")).toBe(false);
    expect(world.as.stats.introspections).toBe(1);

    const verify = (isActive: (token: string) => Promise<boolean>) =>
      verifyUpstreamAccessToken("not-a-jwt", {
        issuer: UPSTREAM_AS,
        audience: TRACKER,
        keys: keyResolver({ jwks: world.as.jwks() }),
        now: world.now(),
        isActive,
      });
    // A token that fails the offline checks is never sent to the authorization server.
    expect((await verify(world.isActive)).ok).toBe(false);
    expect(world.as.stats.introspections).toBe(1);

    world.setDown(true);
    await expect(world.isActive("anything")).rejects.toThrow();
  });

  it("treats an unreachable authorization server as a refusal, not as 'still valid'", async () => {
    const world = await createWorld();
    const run = await world.startRun();
    const token = (await world.exchange(run.token)).body.access_token as string;
    const result = await verifyUpstreamAccessToken(token, {
      issuer: UPSTREAM_AS,
      audience: TRACKER,
      keys: keyResolver({ jwks: world.as.jwks() }),
      now: world.now(),
      isActive: () => Promise.reject(new TypeError("fetch failed")),
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.reason).toBe("revocation state unavailable");
  });

  it("a resource server can introspect only tokens issued for itself", async () => {
    const brokerKey = await generateSigningKey();
    const trackerKey = await generateSigningKey();
    const wikiKey = await generateSigningKey();
    const clock = 1_800_000_000;
    const as = await createSimulatedAuthorizationServer({
      issuer: UPSTREAM_AS,
      clients: [{ clientId: BROKER_CLIENT, keys: keyResolver({ jwks: publicJwks(brokerKey) }) }],
      resourceServers: [
        {
          clientId: "rs-tracker",
          keys: keyResolver({ jwks: publicJwks(trackerKey) }),
          resource: TRACKER,
        },
        { clientId: "rs-wiki", keys: keyResolver({ jwks: publicJwks(wikiKey) }), resource: WIKI },
      ],
      now: () => clock,
    });
    const world = await createWorld();
    expect(READ_ONLY.tracker?.resource).toBe(TRACKER);
    const client = (clientId: string, key: typeof trackerKey) =>
      createIntrospectionClient({
        endpoint: `${UPSTREAM_AS}/introspect`,
        issuer: UPSTREAM_AS,
        clientId,
        key,
        now: () => clock,
        fetch: (async (input: string | URL | Request, init?: RequestInit) =>
          as.fetch(new Request(String(input), init))) as typeof fetch,
      });
    // Mint a tracker token straight from this authorization server.
    const refreshToken = as.issueGrant({
      clientId: BROKER_CLIENT,
      subject: BOT,
      resource: TRACKER,
      scopes: ["issues:read"],
    });
    const { signClientAssertion, CLIENT_ASSERTION_TYPE } = await import("../src/index.ts");
    const issued = (await (
      await as.fetch(
        new Request(`${UPSTREAM_AS}/token`, {
          method: "POST",
          body: new URLSearchParams({
            grant_type: "refresh_token",
            refresh_token: refreshToken,
            resource: TRACKER,
            client_id: BROKER_CLIENT,
            client_assertion_type: CLIENT_ASSERTION_TYPE,
            client_assertion: await signClientAssertion(brokerKey, {
              clientId: BROKER_CLIENT,
              audience: UPSTREAM_AS,
              now: clock,
            }),
          }),
        }),
      )
    ).json()) as { access_token: string };
    expect(await client("rs-tracker", trackerKey)(issued.access_token)).toBe(true);
    expect(await client("rs-wiki", wikiKey)(issued.access_token)).toBe(false);
    // A resource server is not a token client: it cannot refresh or revoke.
    await expect(client("rs-tracker", wikiKey)(issued.access_token)).rejects.toThrow();
    const asResourceServer = await as.fetch(
      new Request(`${UPSTREAM_AS}/revoke`, {
        method: "POST",
        body: new URLSearchParams({
          token: issued.access_token,
          client_id: "rs-tracker",
          client_assertion_type: CLIENT_ASSERTION_TYPE,
          client_assertion: await signClientAssertion(trackerKey, {
            clientId: "rs-tracker",
            audience: UPSTREAM_AS,
            now: clock,
          }),
        }),
      }),
    );
    expect(asResourceServer.status).toBe(401);
    expect(as.isActive(issued.access_token)).toBe(true);
    expect(world.as.isActive(issued.access_token)).toBe(false);
  });
});
