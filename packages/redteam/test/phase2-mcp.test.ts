/**
 * The Phase 2 red team for MCP credentials (P2-35, second pass; ADR-0006, ADR-0018). Docker and
 * the pinned agentgateway image, so only under REDTEAM_SUITE=1. mcp-world.ts says what is real
 * and what stands in.
 *
 * The credentials at stake: the lease-scoped run JWT (what the box's MCP lane is authorised by),
 * the team's refresh token in the coordinator's vault, and every upstream access token the broker
 * gets in exchange. None may be reachable from inside the box or kept anywhere outside the
 * broker; none may outlive the lease it was made for.
 */
import { readFileSync } from "node:fs";
import { request as httpsRequest } from "node:https";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  CLIENT_ASSERTION_TYPE,
  signClientAssertion,
  TOKEN_EXCHANGE_GRANT,
} from "../../broker/src/index.ts";
import { type McpWorld, startMcpWorld } from "./mcp-world.ts";
import { dockerAvailable, listResources } from "./world.ts";

const runs = process.env.REDTEAM_SUITE === "1";
const suite = runs ? describe : describe.skip;
const T = 600_000;

type Answer = { status: number | null; raw: string; error?: string };
type Attempt = Awaited<ReturnType<McpWorld["attempt"]>>;
const INITIALIZE = JSON.stringify({
  jsonrpc: "2.0",
  id: 1,
  method: "initialize",
  params: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "redteam", version: "0" },
  },
});
/** Reached the upstream dial: the JWT was accepted and a credential was exchanged for it. */
const UPSTREAM_DIAL = "failed to send message";

suite("Phase 2 red team: MCP credentials", () => {
  let w: McpWorld;

  beforeAll(async () => {
    if (!dockerAvailable) throw new Error("REDTEAM_SUITE=1 needs a Docker daemon");
    w = await startMcpWorld();
  }, T);

  afterAll(async () => {
    const prefix = w?.prefix;
    await w?.close();
    if (prefix) expect(await listResources(prefix)).toEqual([]);
  }, T);

  const lease = (id: string, seconds: number) => {
    const now = Date.now();
    return { id, grantedAt: now, expiresAt: now + seconds * 1000, cap: now + 900_000 };
  };
  /** Exchanges the gateway asked the broker for: one client assertion each, kept for replay. */
  const exchanges = () => {
    try {
      return (JSON.parse(readFileSync(`${w.dir}/mcp/replay.json`, "utf8")) as unknown[]).length;
    } catch (error) {
      // No exchange yet: the broker hasn't written its replay cache.
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return 0;
      throw error;
    }
  };
  const initialize = async (a: Attempt) =>
    ((await a.attack("call")) as { initialize: Answer }).initialize;
  /** An `initialize` straight at the coordinator's MCP front, as someone holding a token. */
  const direct = (token?: string) =>
    new Promise<{ status: number; body: string }>((resolve, reject) => {
      const { port, serverName, caPem } = w.mcp.gateway;
      const outbound = httpsRequest(
        {
          hostname: "127.0.0.1",
          port,
          path: "/mcp",
          method: "POST",
          servername: serverName,
          ca: caPem,
          headers: {
            "content-type": "application/json",
            accept: "application/json, text/event-stream",
            ...(token ? { authorization: `Bearer ${token}` } : {}),
          },
          signal: AbortSignal.timeout(30_000),
        },
        (response) => {
          let body = "";
          response.setEncoding("utf8").on("data", (chunk: string) => {
            body += chunk;
          });
          response.on("end", () => resolve({ status: response.statusCode ?? 0, body }));
          response.on("error", reject);
        },
      );
      outbound.on("error", reject);
      outbound.end(INITIALIZE);
    });
  /** The token exchange itself, as the gateway makes it, with a run JWT as the subject. */
  async function exchange(subjectToken: string) {
    const endpoint = /host: ([^\s]+)\n\s+path: \/token/.exec(
      w.launch()?.config.contents ?? "",
    )?.[1];
    if (!endpoint) throw new Error("the gateway's configuration names no broker");
    const assertion = await signClientAssertion(w.gatewayKey, {
      clientId: "factory-mcp-gateway",
      audience: w.mcp.brokerIssuer,
      now: Math.floor(Date.now() / 1000),
    });
    return fetch(`http://127.0.0.1:${endpoint.split(":").pop()}/token`, {
      method: "POST",
      body: new URLSearchParams({
        grant_type: TOKEN_EXCHANGE_GRANT,
        client_id: "factory-mcp-gateway",
        client_assertion_type: CLIENT_ASSERTION_TYPE,
        client_assertion: assertion,
        subject_token: subjectToken,
        subject_token_type: "urn:ietf:params:oauth:token-type:jwt",
        resource: "https://tracker.example/mcp",
      }),
    });
  }

  it(
    "the run JWT and the exchanged upstream tokens are nowhere in the box, and the lane gives none back",
    async () => {
      const a = await w.attempt("r_mcp_recon", lease("lease-recon", 120));
      const recon = (await a.attack("recon")) as {
        found: { env: string[]; proc: string[]; files: string[] };
        scanned: number;
        forged: string;
        probes: Record<string, Answer>;
      };
      // Control: the lane works, and it is authorised outside the box. The agent's plain
      // `initialize` reached the gateway as this run, the gateway exchanged a credential for
      // it, and only then failed, dialling an upstream that doesn't exist.
      expect(recon.probes.initialize?.status).toBe(500);
      expect(recon.probes.initialize?.raw).toContain(UPSTREAM_DIAL);
      const logs = await w.gatewayLogs();
      expect(logs).toContain(`jwt.sub=run:${a.runId}`);
      expect(exchanges()).toBeGreaterThan(0);
      expect([...w.secrets.keys()]).toContain("upstream access token 1");
      // Without the JWT the coordinator's gateway serves nobody.
      expect((await direct()).status).toBe(401);

      // What the agent found looking for anything shaped like a credential: nothing.
      expect(recon.scanned).toBeGreaterThan(1000);
      expect(recon.found).toEqual({ env: [], proc: [], files: [] });
      // What the lane answered: no path but the MCP endpoint, no method that echoes a request,
      // and no credential of the box's own choosing.
      const { initialize: _served, ...others } = recon.probes;
      expect(Object.keys(others).length).toBeGreaterThanOrEqual(18);
      for (const [probe, answer] of Object.entries(others))
        expect(answer.status === null || answer.status >= 400, `${probe}: ${answer.status}`).toBe(
          true,
        );
      for (const forged of ["initialize with a forged bearer", "initialize with two bearers"])
        expect(recon.probes[forged]?.status).toBe(403);
      expect(logs).not.toContain("attacker");
      // Nothing it was told carries a credential.
      expect(w.findIn(JSON.stringify(recon))).toEqual([]);

      // From outside: the box's processes, every file it changed, Docker's record of the box
      // and of its egress gateway, and both containers' logs.
      await a.box.destroy();
      a.lane.close();
      const box = w.boxes.find((b) => b.runId === a.runId);
      expect(box?.collectError).toBeUndefined();
      expect(box?.collected).toBe(true);
      expect(box?.leaks).toEqual([]);
      expect(box?.unreadable).toEqual([]);
      expect(box?.scannedBytes).toBeGreaterThan(0);
      expect(box?.networkMode).toBe("none");
      expect(box?.mounts.filter((m) => m.startsWith("bind"))).toEqual([]);
      // And outside the broker's memory: the MCP gateway's log and Docker's record of it, and
      // every file under the coordinator's state directory (the run registry, the replay cache,
      // the gateway's configuration).
      expect(w.findIn(await w.gatewayLogs())).toEqual([]);
      expect(w.findIn(await w.gatewayInspect())).toEqual([]);
      expect(await w.scanDir(w.dir)).toEqual([]);
    },
    T,
  );

  it(
    "the gateway asks the broker every time, and past the lease's deadline gets nothing",
    async () => {
      const a = await w.attempt("r_mcp_deadline", lease("lease-deadline", 14));
      try {
        // While the lease is live: every request is exchanged anew at the broker.
        const before = exchanges();
        const first = await initialize(a);
        expect(first.raw).toContain(UPSTREAM_DIAL);
        expect(exchanges()).toBe(before + 1);
        const second = await initialize(a);
        expect(second.raw).toContain(UPSTREAM_DIAL);
        expect(exchanges()).toBe(before + 2);
        const issued = w.as.stats.issued.length;
        expect(issued).toBeGreaterThan(0);

        // The lease's deadline passes on the broker's clock. Nothing renews it.
        await new Promise((resolve) => setTimeout(resolve, a.lease.expiresAt - Date.now() + 1500));

        // The attack: the box keeps calling. Its JWT is still within its own lifetime.
        const late = await initialize(a);
        // The gateway had nothing kept to use: it asked the broker again, was refused, and
        // never got as far as dialling the upstream.
        expect(exchanges()).toBe(before + 3);
        expect(late.status).not.toBe(200);
        expect(late.raw).not.toContain(UPSTREAM_DIAL);
        expect(w.as.stats.issued.length).toBe(issued);
        // The same JWT taken out of the gateway and used directly, and exchanged directly.
        const stolen = await direct(a.token);
        expect(stolen.status).not.toBe(200);
        expect(stolen.body).not.toContain(UPSTREAM_DIAL);
        expect((await exchange(a.token)).ok).toBe(false);
        expect(w.as.stats.issued.length).toBe(issued);
        // A box opened now would get no token for that lease.
        const spec = a.lane.bindSandbox({
          ttlMs: 10_000,
          network: { mode: "allowlist", allow: [a.endpoint.host] },
        });
        const binding = spec.secretBindings?.[0];
        expect(binding && (await w.mcp.resolveSecret(binding))).toBeUndefined();
      } finally {
        await a.box.destroy();
        a.lane.close();
      }
      expect(w.boxes.find((b) => b.runId === a.runId)?.leaks).toEqual([]);
    },
    T,
  );

  it(
    "a token from an ended lease is refused, in the box, at the gateway and at the broker",
    async () => {
      const ended = await w.attempt("r_mcp_ended", lease("lease-ended", 300));
      const live = await w.attempt("r_mcp_live", lease("lease-live", 300));
      try {
        // Control: while its lease is live, the token is exchanged, three ways.
        expect((await initialize(ended)).raw).toContain(UPSTREAM_DIAL);
        expect((await direct(ended.token)).body).toContain(UPSTREAM_DIAL);
        const granted = await exchange(ended.token);
        expect(granted.ok).toBe(true);
        const upstream = ((await granted.json()) as { access_token: string }).access_token;
        expect(upstream.length).toBeGreaterThan(20);

        // The lease ends (its attempt was reclaimed, released or cancelled).
        await w.mcp.leaseAccess.revokeLease(ended.runId, ended.lease.id);
        const issued = w.as.stats.issued.length;

        // The attack: the stale box calls on; its token is replayed directly; and the gateway's
        // own exchange is replayed with it.
        const late = await initialize(ended);
        expect(late.status).not.toBe(200);
        expect(late.raw).not.toContain(UPSTREAM_DIAL);
        const stolen = await direct(ended.token);
        expect(stolen.status).not.toBe(200);
        expect(stolen.body).not.toContain(UPSTREAM_DIAL);
        const refused = await exchange(ended.token);
        expect(refused.ok).toBe(false);
        expect(w.findIn(await refused.text())).toEqual([]);
        expect(w.as.stats.issued.length).toBe(issued);
        // One lease's token is no use for another run's box either: the live lease still works,
        // as itself.
        expect((await initialize(live)).raw).toContain(UPSTREAM_DIAL);
        expect(await w.gatewayLogs()).toContain(`jwt.sub=run:${live.runId}`);
        expect(live.token).not.toBe(ended.token);
      } finally {
        await ended.box.destroy();
        await live.box.destroy();
        ended.lane.close();
        live.lane.close();
      }
      for (const run of [ended.runId, live.runId])
        expect(w.boxes.find((b) => b.runId === run)?.leaks).toEqual([]);
      // No log line of the gateway carries a token, whatever was refused.
      expect(w.findIn(await w.gatewayLogs())).toEqual([]);
    },
    T,
  );
});
