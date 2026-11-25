import { describe, expect, it } from "vitest";
import {
  createMemoryVault,
  createUpstreamTokenSource,
  generateSigningKey,
  secret,
  type UpstreamTokenRequest,
  type UpstreamTokenSourceOptions,
} from "../src/index.ts";
import { BOT, BROKER_CLIENT, TRACKER, UPSTREAM_AS } from "./support.ts";

const RESOURCE = {
  resource: TRACKER,
  issuer: UPSTREAM_AS,
  tokenEndpoint: `${UPSTREAM_AS}/token`,
  revocationEndpoint: `${UPSTREAM_AS}/revoke`,
  clientId: BROKER_CLIENT,
};

function request(runId: string, scopes: string[] = ["issues:read"]): UpstreamTokenRequest {
  return { runId, resource: RESOURCE, subject: BOT, scopes };
}

/** A token source in front of a provider whose token endpoint answers only when released. */
async function heldProvider(options: Partial<UpstreamTokenSourceOptions> = {}) {
  const vault = createMemoryVault();
  await vault.put(
    { issuer: UPSTREAM_AS, subject: BOT, resource: TRACKER },
    { refreshToken: secret("test-refresh-token"), scopes: ["issues:read", "issues:write", "x"] },
  );
  const calls = { token: 0, revoke: 0 };
  let entered = Promise.withResolvers<void>();
  let gate = Promise.withResolvers<void>();
  const source = createUpstreamTokenSource({
    vault,
    clientKey: await generateSigningKey(),
    now: () => 1_800_000_000,
    fetch: (async (url: string | URL | Request) => {
      if (String(url).endsWith("/revoke")) {
        calls.revoke += 1;
        return new Response(null, { status: 200 });
      }
      calls.token += 1;
      const mine = gate;
      entered.resolve();
      await mine.promise;
      return Response.json({
        access_token: `test-token-${calls.token}`,
        expires_in: 60,
        token_type: "Bearer",
      });
    }) as typeof fetch,
    ...options,
  });
  return {
    source,
    calls,
    /** Resolves once the provider has received a token request. */
    entered: () => entered.promise,
    /** Lets the request in flight finish, and holds the next one. */
    release() {
      const open = gate;
      entered = Promise.withResolvers<void>();
      gate = Promise.withResolvers<void>();
      open.resolve();
    },
  };
}

describe("requests waiting on one connection", () => {
  it("answers a queued request the moment its run ends, without waiting for the provider", async () => {
    const provider = await heldProvider();
    const first = provider.source.get(request("active"));
    await provider.entered();
    const queued = provider.source.get(request("ended"));
    await provider.source.revokeRun("ended");
    // The provider is still holding the first request; the queued one is already answered.
    const answer = await queued;
    expect(answer.ok).toBe(false);
    if (!answer.ok) expect(answer.error.code).toBe("run_ended");
    expect(provider.calls.token).toBe(1);
    provider.release();
    expect((await first).ok).toBe(true);
    expect(provider.calls.token).toBe(1);
    // And nothing is fetched for an ended run later either.
    const late = await provider.source.get(request("ended"));
    expect(late.ok).toBe(false);
    expect(provider.calls.token).toBe(1);
  });

  it("refuses a request whose turn does not come in time, and never sends it", async () => {
    const provider = await heldProvider({ maxQueueWaitMs: 20 });
    const first = provider.source.get(request("slow"));
    await provider.entered();
    const started = Date.now();
    const waiting = await provider.source.get(request("waiting"));
    expect(Date.now() - started).toBeLessThan(2000);
    expect(waiting.ok).toBe(false);
    if (!waiting.ok) {
      expect(waiting.error).toEqual({
        code: "unavailable",
        detail: "waited too long for this connection",
      });
    }
    provider.release();
    expect((await first).ok).toBe(true);
    expect(provider.calls.token).toBe(1);
    // The run is not dead: once the connection is free it is served.
    const retry = provider.source.get(request("waiting"));
    await provider.entered();
    provider.release();
    expect((await retry).ok).toBe(true);
  });

  it("bounds how many requests one run, and all runs together, may queue", async () => {
    const provider = await heldProvider({ maxQueuedPerRun: 2, maxQueuedPerConnection: 3 });
    const first = provider.source.get(request("r0"));
    await provider.entered();
    // Distinct scope sets, so each is its own request.
    const greedy = [["issues:read"], ["issues:write"], ["x"]].map((scopes) =>
      provider.source.get(request("greedy", scopes)),
    );
    const third = await greedy[2];
    expect(third?.ok).toBe(false);
    if (third && !third.ok) {
      expect(third.error.detail).toBe("too many requests waiting on this connection");
    }
    // Another run still gets a place: one run cannot fill the queue alone.
    const polite = provider.source.get(request("polite"));
    const overflow = await provider.source.get(request("late"));
    expect(overflow.ok).toBe(false);

    // Release each request only once it is held at the upstream: a release with nothing held
    // would be lost, and the last request would wait forever (this hung under load).
    for (let served = 0; served < 4; served++) {
      await provider.entered();
      provider.release();
    }
    const results = await Promise.all([first, greedy[0], greedy[1], polite]);
    expect(results.map((result) => result?.ok)).toEqual([true, true, true, true]);
    expect(provider.calls.token).toBe(4);
  });

  it("shares one refresh between identical requests of a run", async () => {
    const provider = await heldProvider();
    const all = Array.from({ length: 20 }, () => provider.source.get(request("r1")));
    await provider.entered();
    provider.release();
    const results = await Promise.all(all);
    expect(results.every((result) => result.ok)).toBe(true);
    expect(provider.calls.token).toBe(1);
  });

  it("lets a refresh that already started finish when its run ends, then revokes the token", async () => {
    // Abandoning a refresh halfway could lose the rotated refresh token.
    const provider = await heldProvider();
    const pending = provider.source.get(request("r1"));
    await provider.entered();
    const ended = provider.source.revokeRun("r1");
    provider.release();
    const result = await pending;
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.code).toBe("run_ended");
    await ended;
    expect(provider.calls).toEqual({ token: 1, revoke: 1 });
  });
});
