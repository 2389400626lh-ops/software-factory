/**
 * MCP for a team's workers (P2-F48, P2-R3a H1), the coordinator's half, in one process: a worker
 * lease's run token minted in its handover beside its model token, through the real `wireMcp`
 * (broker, run key ring, TLS front) before a gateway that enforces the token as agentgateway
 * does; named in the lease's data-plane grant; sent with the assignment; and dead with the lease.
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { StageInstance } from "@agentrail/contracts";
import type { WorkerRoutesService } from "@agentrail/sync";
import type { AgentStageRequest, AttemptAssignment, LeaseAccess } from "@agentrail/workflow";
import { afterEach, expect, it } from "vitest";
import { createMemoryVault, generateSigningKey, secret } from "../../broker/src/index.ts";
import type { WorkerAttemptAccess } from "../../sync/src/contract.ts";
import { remoteMcpAccess, wireMcp } from "../src/up-mcp.ts";
import { type ServeWorkersMcp, serveWorkersMcp } from "../src/up-serve-workers.ts";
import { enforcingMcpGateway, mcpCall, trackerUpstream } from "./serve-workers/mcp-fakes.ts";
import { fakeMcpAuthorization, MCP_CLIENT_ID, MCP_ISSUER, MCP_RESOURCE } from "./wave3/support.ts";

const ACTOR = "bot:acme";
const stage: StageInstance = { id: "implement", attempt: 1 };
const tracker = {
  name: "tracker",
  spec: { mcp: [{ server: "tracker", tools: ["list_issues"] }], context: { budget_tokens: 100 } },
};

const closers: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const close of closers.splice(0).reverse()) await close().catch(() => undefined);
});

async function deployment() {
  const stateDir = await mkdtemp(join(tmpdir(), "sf-p2-f48-mcp-"));
  closers.push(() => rm(stateDir, { recursive: true, force: true }));
  const clientKey = await generateSigningKey();
  const gatewayKey = await generateSigningKey();
  const authorization = await fakeMcpAuthorization({ clientKey, actor: ACTOR });
  const upstream = trackerUpstream(authorization.as);
  const gateway = enforcingMcpGateway({ gatewayKey, upstream: upstream.upstream });
  const mcp = await wireMcp({
    stateDir,
    team: "acme",
    clientKey,
    gatewayKey,
    vault: createMemoryVault(),
    grants: [{ server: "tracker", tools: ["list_issues", "delete_issue"] }],
    upstreams: [
      {
        server: "tracker",
        resource: MCP_RESOURCE,
        issuer: MCP_ISSUER,
        tokenEndpoint: `${MCP_ISSUER}/token`,
        revocationEndpoint: `${MCP_ISSUER}/revoke`,
        clientId: MCP_CLIENT_ID,
        scopes: ["read"],
      },
    ],
    transport: async (url, init) => {
      const answer = await authorization.transport(url, init);
      if (!answer) throw new Error(`unexpected outbound call to ${url.origin}`);
      return answer;
    },
    gateway: gateway.runtime,
  });
  closers.push(() => mcp.close());
  // The team connected the tracker once.
  await mcp.connect(
    { issuer: MCP_ISSUER, subject: ACTOR, resource: MCP_RESOURCE },
    {
      refreshToken: secret(
        authorization.as.issueGrant({
          clientId: MCP_CLIENT_ID,
          subject: ACTOR,
          resource: MCP_RESOURCE,
          scopes: ["read"],
        }),
      ),
      scopes: ["read"],
    },
  );
  return { mcp, gateway, upstream };
}

/** The dispatcher's side, faked: its lease records, its model tokens, its data plane, its claims. */
function dispatcher(workerMcp: ServeWorkersMcp) {
  const records = new Map<
    string,
    { request: AgentStageRequest; worker: string; grantedAt: number; cap: number }
  >();
  const installed: Record<string, unknown>[] = [];
  const revoked: string[] = [];
  const base: LeaseAccess = {
    model: {
      mint: async (lease) => ({
        ok: true,
        value: { token: `test-token-model-${lease.leaseId}`, expiresAt: lease.expiresAt },
      }),
      revoke: async (id) => {
        revoked.push(id);
      },
    },
    dataPlane: {
      installGrant: async (grant) => {
        installed.push({ ...grant });
        return { ok: true, value: undefined };
      },
      renewGrant: async () => ({ ok: true, value: undefined }),
      revokeGrant: async (id) => {
        revoked.push(id);
        return { ok: true, value: undefined };
      },
    },
  };
  const access = workerMcp.access(base);
  const assignments = new Map<string, AttemptAssignment>();
  const routes = {
    admit: () => {},
    hello: async () => ({ ok: true, value: {} }),
    claim: async (_worker: string, claim: { claimId: string }) => ({
      ok: true,
      value: assignments.get(claim.claimId) ?? null,
    }),
  } as unknown as WorkerRoutesService;
  const service = workerMcp.service(routes);
  /** What the dispatcher does in a handover: the record, the model token, the data-plane grant. */
  async function handOver(leaseId: string, worker: string, profile?: typeof tracker) {
    const now = Date.now();
    const request = {
      runId: `run-${leaseId}`,
      stage,
      ...(profile ? { profile } : {}),
    } as unknown as AgentStageRequest;
    records.set(leaseId, { request, worker, grantedAt: now, cap: now + 3_600_000 });
    const minted = await access.model?.mint({
      id: `mt:${leaseId}`,
      runId: request.runId,
      leaseId: leaseId as never,
      stage,
      expiresAt: now + 30_000,
      cap: now + 3_600_000,
    });
    if (minted?.ok)
      await access.dataPlane?.installGrant({
        id: `dp:${leaseId}`,
        peerId: `n${worker}`,
        expiresAt: now + 30_000,
        maxExpiresAt: now + 3_600_000,
        modelToken: minted.value.token,
      });
    assignments.set(`c-${leaseId}`, {
      claimId: `c-${leaseId}`,
      lease: {
        leaseId,
        fence: {},
        expiresAt: now + 30_000,
        ttlMs: 30_000,
        remainingMs: 30_000,
        heartbeatMs: 1000,
      },
      request,
      access: { model: { token: "test-token-model", expiresAt: now + 30_000 } },
    } as unknown as AttemptAssignment);
    return minted;
  }
  const claim = async (leaseId: string) => {
    const r = await service.claim(
      "worker-a",
      { claimId: `c-${leaseId}` } as never,
      new AbortController().signal,
    );
    if (!r.ok || !r.value) throw new Error("no assignment");
    return r.value.access as WorkerAttemptAccess;
  };
  return { records, installed, revoked, access, service, handOver, claim };
}

it("mints a worker lease's MCP token in its handover, names it in its data-plane grant, and sends it with the assignment", async () => {
  const { mcp, gateway, upstream } = await deployment();
  const workerMcp = serveWorkersMcp({
    mint: remoteMcpAccess(mcp),
    lease: async (id) => d.records.get(id),
    gateway: mcp.gateway,
  });
  const d = dispatcher(workerMcp);
  await d.service.hello("worker-a", { mcp: true } as never);
  expect(await d.handOver("L1", "worker-a", tracker)).toMatchObject({ ok: true });
  const held = workerMcp.held("L1");
  if (!held) throw new Error("the lease got no MCP access");
  // The coordinator's gateway, by its front, with the certificate to pin.
  expect(held.authority).toBe(`gateway.factory.internal:${mcp.gateway.port}`);
  expect(held.caPem).toBe(mcp.gateway.caPem);
  // Named in the lease's data-plane grant, beside its model token.
  expect(d.installed).toEqual([expect.objectContaining({ id: "dp:L1", mcpToken: held.token })]);
  // Sent with the assignment, and again with a replayed claim's.
  expect((await d.claim("L1")).mcp).toEqual(held);
  expect((await d.claim("L1")).mcp).toEqual(held);

  // At the gateway: the one allowed tool listed, and called; another refused.
  const list = await mcpCall(mcp.gateway, held.token, { method: "tools/list" });
  expect(list).toMatchObject({
    status: 200,
    body: { result: { tools: [{ name: "tracker_list_issues" }] } },
  });
  const call = await mcpCall(mcp.gateway, held.token, {
    method: "tools/call",
    params: { name: "tracker_list_issues", arguments: {} },
  });
  expect(call).toMatchObject({ status: 200, body: { result: { content: [{ type: "text" }] } } });
  const refused = await mcpCall(mcp.gateway, held.token, {
    method: "tools/call",
    params: { name: "tracker_delete_issue", arguments: {} },
  });
  expect(refused).toMatchObject({
    status: 200,
    body: { error: { message: "unknown tool: tracker_delete_issue" } },
  });
  expect(upstream.calls).toEqual(["list_issues"]);

  // The lease ends: the dispatcher revokes its model token, its grant and the broker's lease.
  await d.access.model?.revoke("mt:L1");
  expect(workerMcp.held("L1")).toBeUndefined();
  await mcp.leaseAccess.revokeLease("run-L1", "L1");
  const after = await mcpCall(mcp.gateway, held.token, {
    method: "tools/call",
    params: { name: "tracker_list_issues", arguments: {} },
  });
  expect(after).toMatchObject({ body: { error: { message: "upstream authorization failed" } } });
  expect(upstream.calls).toEqual(["list_issues"]);
  expect(gateway.seen.at(-1)).toEqual({ method: "tools/call", outcome: "exchange_refused" });
});

it("mints nothing for a profile without MCP, or for a worker that didn't say it can; a failed mint fails the handover", async () => {
  const { mcp } = await deployment();
  let failing = false;
  const mint = remoteMcpAccess(mcp);
  const workerMcp = serveWorkersMcp({
    mint: async (lease) => {
      if (failing) throw new Error("the broker refused the lease");
      return mint(lease);
    },
    lease: async (id) => d.records.get(id),
    gateway: mcp.gateway,
  });
  const d = dispatcher(workerMcp);
  // No hello saying `mcp` (an older worker, or one without Docker's egress gateway).
  await d.service.hello("worker-a", {} as never);
  expect(await d.handOver("L1", "worker-a", tracker)).toMatchObject({ ok: true });
  expect(workerMcp.held("L1")).toBeUndefined();
  expect((await d.claim("L1")).mcp).toBeUndefined();
  expect(d.installed[0]).not.toHaveProperty("mcpToken");
  // A profile that names no MCP server.
  await d.service.hello("worker-a", { mcp: true } as never);
  expect(await d.handOver("L2", "worker-a")).toMatchObject({ ok: true });
  expect(workerMcp.held("L2")).toBeUndefined();
  // A mint that fails fails the model mint, so the dispatcher ends the handover.
  failing = true;
  expect(await d.handOver("L3", "worker-a", tracker)).toEqual({
    ok: false,
    error: {
      code: "mcp_unavailable",
      message: "its MCP token wasn't minted: the broker refused the lease",
    },
  });
  expect(workerMcp.held("L3")).toBeUndefined();
  expect(d.installed.map((g) => g.id)).toEqual(["dp:L1", "dp:L2"]);
});

it("on a data plane that can't forward MCP, mints only for workers on this host", async () => {
  const { mcp } = await deployment();
  const workerMcp = serveWorkersMcp({
    mint: remoteMcpAccess(mcp),
    lease: async (id) => d.records.get(id),
    gateway: mcp.gateway,
  });
  const d = dispatcher(workerMcp);
  const grant = (relay: boolean) =>
    ({ key: relay ? "nworker" : "local", pools: "*", tags: "*", relay, trusted: false }) as const;
  d.service.admit("worker-a", grant(true));
  d.service.admit("worker-b", grant(false));
  await d.service.hello("worker-a", { mcp: true } as never);
  await d.service.hello("worker-b", { mcp: true } as never);
  workerMcp.withoutRelay();
  await d.handOver("L1", "worker-a", tracker);
  await d.handOver("L2", "worker-b", tracker);
  expect(workerMcp.held("L1")).toBeUndefined();
  expect(workerMcp.held("L2")).toMatchObject({
    authority: `gateway.factory.internal:${mcp.gateway.port}`,
  });
});
