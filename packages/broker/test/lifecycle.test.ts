import { beforeEach, describe, expect, it } from "vitest";
import { createRunRegistry, generateSigningKey } from "../src/index.ts";
import {
  BOT,
  command,
  createWorld,
  READ_ONLY,
  TRACKER,
  tamper,
  UPSTREAM_AS,
  WIKI,
  type World,
} from "./support.ts";

let world: World;
beforeEach(async () => {
  world = await createWorld();
});

function startCommand(run: Awaited<ReturnType<World["mint"]>>) {
  return {
    cmd: "run.start" as const,
    run: {
      id: run.claims.run_id,
      jti: run.claims.jti,
      exp: run.claims.exp,
      actor: run.claims.act.sub,
      resources: Object.values(run.claims.allowed).map((server) => server.resource),
    },
  };
}

describe("run lifecycle", () => {
  it("a token works only between run.start and run.end", async () => {
    const run = await world.mint();
    expect((await world.exchange(run.token)).status).toBe(400);

    const started = await world.admin(await command(world, startCommand(run)));
    expect(started).toEqual({ status: 200, body: { status: "registered" } });
    expect((await world.exchange(run.token)).status).toBe(200);

    const ended = await world.admin(
      await command(world, { cmd: "run.end", run: { id: run.claims.run_id } }),
    );
    expect(ended.status).toBe(200);
    expect(ended.body).toEqual({ status: "ended", known: true, revoked: 1, failed: 0 });

    // The token is still validly signed and unexpired; the run is over, so it is dead.
    expect(run.claims.exp).toBeGreaterThan(world.now());
    const reused = await world.exchange(run.token);
    expect(reused.status).toBe(400);
    expect(reused.body.error).toBe("invalid_grant");
    expect(world.audit.at(-1)?.reason).toBe("run ended");
  });

  it("revokes the run's upstream tokens at the authorization server when the run ends", async () => {
    const run = await world.startRun({
      allowed: {
        ...READ_ONLY,
        wiki: { resource: WIKI, tools: ["search_pages"], scopes: ["pages:read"] },
      },
    });
    const other = await world.startRun();
    const mine = [
      (await world.exchange(run.token, TRACKER)).body.access_token as string,
      (await world.exchange(run.token, WIKI)).body.access_token as string,
    ];
    const theirs = (await world.exchange(other.token, TRACKER)).body.access_token as string;
    expect(mine.every((token) => world.as.isActive(token))).toBe(true);

    expect(await world.broker.endRun(run.claims.run_id)).toEqual({
      known: true,
      revoked: 2,
      failed: 0,
    });
    expect(mine.some((token) => world.as.isActive(token))).toBe(false);
    // Another run's token is untouched: tokens are never shared between runs.
    expect(world.as.isActive(theirs)).toBe(true);
    expect(mine).not.toContain(theirs);
  });

  it("an ended run cannot be started again", async () => {
    const run = await world.startRun();
    await world.broker.endRun(run.claims.run_id);
    const again = await world.admin(await command(world, startCommand(run)));
    expect(again.status).toBe(409);
    expect(again.body.status).toBe("run_ended");
    const reminted = await world.mint({ runId: run.claims.run_id });
    expect((await world.admin(await command(world, startCommand(reminted)))).status).toBe(409);
    expect((await world.exchange(reminted.token)).status).toBe(400);
  });

  it("an end that arrives before its start still wins", async () => {
    const run = await world.mint();
    const early = await world.admin(
      await command(world, { cmd: "run.end", run: { id: run.claims.run_id } }),
    );
    expect(early.body.known).toBe(false);
    expect((await world.admin(await command(world, startCommand(run)))).status).toBe(409);
    expect((await world.exchange(run.token)).status).toBe(400);
  });

  it("a long run can register a re-minted token, and both die with the run", async () => {
    const first = await world.startRun({ runId: "r_long", ttlSeconds: 60 });
    world.advance(50);
    const second = await world.startRun({ runId: "r_long", ttlSeconds: 60 });
    world.advance(20);
    expect((await world.exchange(first.token)).status).toBe(400);
    expect((await world.exchange(second.token)).status).toBe(200);
    await world.broker.endRun("r_long");
    expect((await world.exchange(second.token)).status).toBe(400);
  });

  it("the registry keeps runs apart", () => {
    const runs = createRunRegistry();
    expect(runs.status("r_a", "j1")).toBe("unknown");
    expect(runs.register({ runId: "r_a", jti: "j1", exp: 10 })).toBe("registered");
    expect(runs.register({ runId: "r_b", jti: "j2", exp: 10 })).toBe("registered");
    expect(runs.status("r_a", "j1")).toBe("active");
    expect(runs.status("r_a", "j2")).toBe("jti_mismatch");
    expect(runs.end("r_a")).toBe(true);
    expect(runs.end("r_a")).toBe(true);
    expect(runs.status("r_a", "j1")).toBe("ended");
    expect(runs.status("r_b", "j2")).toBe("active");
    expect(runs.register({ runId: "r_a", jti: "j3", exp: 10 })).toBe("ended");
  });
});

describe("preflight", () => {
  it("refuses to start a run whose profile needs a connection nobody made", async () => {
    world = await createWorld({
      connections: [{ subject: BOT, resource: TRACKER, scopes: ["issues:read"] }],
    });
    const run = await world.mint({
      allowed: {
        ...READ_ONLY,
        wiki: { resource: WIKI, tools: ["search_pages"], scopes: ["pages:read"] },
      },
    });
    const result = await world.admin(await command(world, startCommand(run)));
    expect(result.status).toBe(409);
    expect(result.body).toEqual({
      status: "needs_connection",
      missing: [{ resource: WIKI, subject: BOT, reason: "needs_connection" }],
    });
    // Blocked before it starts, not failing halfway: the run was never registered.
    expect((await world.exchange(run.token, TRACKER)).status).toBe(400);
    expect(world.audit.at(-1)?.reason).toBe("run unknown");
  });

  it("reports resources the broker does not know and connections of other subjects", async () => {
    expect(await world.broker.preflight(BOT, [TRACKER, WIKI])).toEqual([]);
    expect(await world.broker.preflight("user:dana", [TRACKER])).toEqual([
      { resource: TRACKER, subject: "user:dana", reason: "needs_connection" },
    ]);
    expect(await world.broker.preflight(BOT, ["https://elsewhere.test/mcp"])).toEqual([
      { resource: "https://elsewhere.test/mcp", subject: BOT, reason: "unknown_resource" },
    ]);
  });

  it("uses only the acting subject's connection, never another subject's", async () => {
    // A run acting as a user with no connection gets nothing, though the bot has one.
    const run = await world.mint({ actor: "user:mallory" });
    await world.broker.startRun({
      id: run.claims.run_id,
      jti: run.claims.jti,
      exp: run.claims.exp,
      actor: "user:mallory",
      resources: [],
    });
    const result = await world.exchange(run.token);
    expect(result.body.error).toBe("invalid_target");
    expect(world.audit.at(-1)?.reason).toBe("upstream needs_connection");
    expect(world.as.stats.issued).toEqual([]);
  });
});

describe("admin commands", () => {
  async function expectUnauthorized(token: string): Promise<void> {
    const result = await world.admin(token);
    expect(result.status).toBe(401);
    expect(result.body).toEqual({ error: "unauthorized" });
  }

  it("cannot be forged with a run token", async () => {
    const run = await world.startRun();
    await expectUnauthorized(run.token);
    // Nor with a run token relabelled as a command.
    await expectUnauthorized(
      tamper(run.token, { header: { typ: "broker-admin+jwt" }, payload: { cmd: "run.end" } }),
    );
    expect((await world.exchange(run.token)).status).toBe(200);
  });

  it("must be signed by the coordinator", async () => {
    const run = await world.mint();
    const attacker = await generateSigningKey();
    await expectUnauthorized(await command(world, startCommand(run), attacker));
    await expectUnauthorized(
      await command(world, startCommand(run), {
        ...attacker,
        kid: world.keys.coordinator.kid,
      }),
    );
    expect((await world.exchange(run.token)).status).toBe(400);
  });

  it("works once: a captured command cannot be replayed", async () => {
    const run = await world.mint();
    const start = await command(world, startCommand(run));
    expect((await world.admin(start)).status).toBe(200);
    await world.broker.endRun(run.claims.run_id);
    await expectUnauthorized(start);
  });

  it("expires quickly", async () => {
    const run = await world.mint();
    const start = await command(world, startCommand(run));
    world.advance(120);
    await expectUnauthorized(start);
  });

  it("is refused when malformed or missing", async () => {
    await expectUnauthorized("");
    await expectUnauthorized("not-a-jwt");
    const bad = await command(world, {
      cmd: "run.start",
      run: { id: "r_x", jti: "j", exp: world.now() + 60, actor: BOT, resources: ["nope"] },
    });
    await expectUnauthorized(bad);
    const noAuth = await world.broker.fetch(
      new Request("https://broker.test/admin/commands", { method: "POST" }),
    );
    expect(noAuth.status).toBe(401);
  });
});

describe("discovery", () => {
  it("publishes only public key material and names its one grant", async () => {
    const jwks = (await (
      await world.broker.fetch(new Request("https://broker.test/.well-known/jwks.json"))
    ).json()) as { keys: Record<string, unknown>[] };
    expect(jwks.keys.length).toBe(1);
    expect(jwks.keys[0]?.d).toBeUndefined();
    expect(jwks.keys[0]?.kid).toBe(world.keys.broker.kid);

    const metadata = (await (
      await world.broker.fetch(
        new Request("https://broker.test/.well-known/oauth-authorization-server"),
      )
    ).json()) as Record<string, unknown>;
    expect(metadata.grant_types_supported).toEqual([
      "urn:ietf:params:oauth:grant-type:token-exchange",
    ]);
    expect(metadata.token_endpoint_auth_methods_supported).toEqual(["private_key_jwt"]);
    expect(UPSTREAM_AS).not.toBe(metadata.issuer);
  });
});
