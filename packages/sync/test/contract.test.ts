import { type EventEnvelope, formatEventId, validate } from "@agentrail/contracts";
import type { Fence } from "@agentrail/core";
import { describe, expect, it } from "vitest";
import {
  type InboundPeerRequest,
  LEASE_HEADER,
  type LogPage,
  MEDIA_TYPE_HEADER,
  NODE_HEADER,
  type PeerAddress,
  type PeerIdentity,
  type PeerRequest,
  type PeerResponse,
  type PeerTransport,
  SYNC_LIMITS,
  SYNC_PREFIX,
  SYNC_PROTOCOL,
  SYNC_ROUTES,
  type SyncErrorBody,
  type SyncHello,
  type SyncRoutes,
  type SyncWelcome,
  type TransportCaller,
} from "../src/index.ts";

/**
 * The contract has no behaviour of its own. These tests pin its constants and show that its
 * interfaces can be implemented and carried as JSON: the shapes P2-01 and P2-02 build on.
 */
const encoder = new TextEncoder();
const decoder = new TextDecoder();
const json = (status: number, body: unknown): PeerResponse => ({
  status,
  headers: { "content-type": "application/json" },
  body: encoder.encode(JSON.stringify(body)),
});

const event: EventEnvelope = {
  id: formatEventId("mini", 7),
  node: "mini",
  seq: 7,
  hlc: "0001795424405000-0000000000-mini",
  type: "run.status_changed",
  typeVersion: 1,
  stream: "run:r_1",
  actor: { kind: "system", component: "scheduler" },
  occurredAt: "2026-11-25T09:00:00.000Z",
  payload: { runId: "r_1", from: "queued", to: "provisioning", reason: "lease_granted" },
};

/** A loopback transport: requests go straight to one set of route groups, through JSON bytes. */
function loopback(groups: SyncRoutes[], identity: PeerIdentity): PeerTransport {
  return {
    async request(_peer: PeerAddress, request: PeerRequest) {
      const inbound: InboundPeerRequest = {
        method: request.method,
        path: request.path,
        headers: { [NODE_HEADER]: identity.node, ...request.headers },
        body: request.body ?? new Uint8Array(),
        signal: request.signal ?? new AbortController().signal,
      };
      const group = groups.find((g) => request.path.startsWith(g.prefix));
      if (!group)
        return { ok: true, value: json(404, { ok: false, error: { code: "not_found" } }) };
      return { ok: true, value: await group.handle(identity, inbound) };
    },
  };
}

describe("the sync contract", () => {
  it("puts every route under one versioned prefix", () => {
    expect(SYNC_PREFIX).toBe(`/sync/v${SYNC_PROTOCOL}`);
    for (const route of Object.values(SYNC_ROUTES))
      expect(route.startsWith(`${SYNC_PREFIX}/`)).toBe(true);
    expect(new Set(Object.values(SYNC_ROUTES)).size).toBe(Object.keys(SYNC_ROUTES).length);
  });

  it("names its headers in lowercase, as transports deliver them", () => {
    for (const header of [NODE_HEADER, LEASE_HEADER, MEDIA_TYPE_HEADER]) {
      expect(header).toBe(header.toLowerCase());
      expect(header.startsWith("x-factory-")).toBe(true);
    }
  });

  it("keeps its limits sane", () => {
    expect(SYNC_LIMITS.pageEvents).toBeGreaterThan(0);
    expect(SYNC_LIMITS.pageBytes).toBeLessThanOrEqual(SYNC_LIMITS.requestBytes);
    expect(SYNC_LIMITS.waitMs).toBeLessThan(60_000);
    // Core's default maximum peer skew is five minutes.
    expect(SYNC_LIMITS.skewMs).toBe(300_000);
  });

  it("carries a log page and a handshake as JSON, with envelopes unchanged", async () => {
    expect(validate("EventEnvelope", event).ok).toBe(true);
    const page: LogPage = {
      events: [event],
      cursor: "c1",
      more: false,
      coordinator: "mini",
      epoch: 2,
    };
    const hello: SyncHello = {
      protocol: SYNC_PROTOCOL,
      version: "0.2.0",
      roles: ["replica"],
      epochSeen: 1,
      clock: Date.parse("2026-11-25T09:00:00Z"),
    };
    const log: SyncRoutes = {
      prefix: `${SYNC_PREFIX}/`,
      async handle(peer, request) {
        if (request.path === SYNC_ROUTES.hello) {
          const asked = JSON.parse(decoder.decode(request.body)) as SyncHello;
          const welcome: SyncWelcome = {
            protocol: SYNC_PROTOCOL,
            node: "mini",
            role: "coordinator",
            coordinator: "mini",
            epoch: 2,
            granted: asked.roles.filter((r) => peer.roles.includes(r)),
            serverTime: asked.clock,
            maxSkewMs: SYNC_LIMITS.skewMs,
          };
          return json(200, welcome);
        }
        if (request.path.startsWith(SYNC_ROUTES.log)) return json(200, page);
        const refused: SyncErrorBody = { ok: false, error: { code: "not_found", message: "no" } };
        return json(404, refused);
      },
    };
    const identity: PeerIdentity = {
      transport: "tailnet",
      node: "alice-mbp",
      key: "nStableNode1",
      roles: ["replica"],
      owner: { kind: "user", id: "alice" },
    };
    const transport = loopback([log], identity);
    const to: PeerAddress = { transport: "tailnet", host: "mini" };
    const said = await transport.request(to, {
      method: "POST",
      path: SYNC_ROUTES.hello,
      body: encoder.encode(JSON.stringify(hello)),
    });
    if (!said.ok) throw new Error(said.error.message);
    const welcome = JSON.parse(decoder.decode(said.value.body)) as SyncWelcome;
    expect(welcome).toMatchObject({ role: "coordinator", epoch: 2, granted: ["replica"] });
    const got = await transport.request(to, { method: "GET", path: `${SYNC_ROUTES.log}?limit=10` });
    if (!got.ok) throw new Error(got.error.message);
    const received = JSON.parse(decoder.decode(got.value.body)) as LogPage;
    expect(received.events).toEqual([event]);
    expect(validate("EventEnvelope", received.events[0]).ok).toBe(true);
  });

  it("puts a lease's fence in one header, as JSON", () => {
    const fence: Fence = { stream: "run:r_1", holder: "alice-mbp", epoch: 3, generation: 2 };
    const header = { [LEASE_HEADER]: JSON.stringify(fence) };
    expect(JSON.parse(header[LEASE_HEADER] as string)).toEqual(fence);
  });

  it("describes callers by what the transport proved", () => {
    const callers: TransportCaller[] = [
      { transport: "unix", declaredNode: "mini-worker", uid: 501 },
      { transport: "tailnet", declaredNode: "alice-mbp", remoteAddr: "100.64.0.7:41234" },
    ];
    expect(callers.map((c) => c.transport)).toEqual(["unix", "tailnet"]);
  });
});
