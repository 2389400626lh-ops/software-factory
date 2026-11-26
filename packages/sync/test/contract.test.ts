import { createHash } from "node:crypto";
import { type EventEnvelope, formatEventId, validate } from "@agentrail/contracts";
import type { Fence } from "@agentrail/core";
import type { CoordinatorAuthority } from "@agentrail/workflow";
import { describe, expect, it } from "vitest";
import {
  type CommitRef,
  type CommitStub,
  DATA_PLANE,
  type InboundPeerRequest,
  LEASE_HEADER,
  type LogCommit,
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
  WORKER_ROUTES,
} from "../src/index.ts";

/**
 * The contract has no behaviour of its own. These tests pin its constants, show that the commit
 * chain is implementable exactly as specified, and that its shapes travel as JSON: what P2-01a,
 * P2-01b and P2-02 build on. Phase 2 has one writer (ADR-0018), so every commit here is `mini`'s.
 */
const encoder = new TextEncoder();
const decoder = new TextDecoder();
const json = (status: number, body: unknown): PeerResponse => ({
  status,
  headers: { "content-type": "application/json" },
  body: encoder.encode(JSON.stringify(body)),
});

/** Canonical JSON: sorted object keys, no whitespace. */
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value !== null && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`).join(",")}}`;
  }
  return JSON.stringify(value);
}
const wire = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;
const sha256 = (text: string) =>
  `sha256:${createHash("sha256").update(text, "utf8").digest("hex")}`;
const genesis = (writer: string) => sha256(`agentrail-commits/v1|${writer}`);
/** The chain rule in `LogCommit`'s comment. */
function chained(previous: string, commit: Omit<LogCommit, "chain">): LogCommit {
  const digest = sha256(canonical(commit));
  return { ...commit, chain: sha256(`${previous}|${digest}`) };
}

const event = (seq: number): EventEnvelope => ({
  id: formatEventId("mini", seq),
  node: "mini",
  seq,
  hlc: `000179542440${5000 + seq}-0000000000-mini`,
  type: "run.status_changed",
  typeVersion: 1,
  stream: "run:r_1",
  actor: { kind: "system", component: "scheduler" },
  occurredAt: "2026-11-25T09:00:00.000Z",
  payload: { runId: "r_1", from: "queued", to: "provisioning", reason: "lease_granted" },
});

const authority = {
  epoch: 1,
  coordinator: "mini",
  writer: "mini",
  key: "nStableMini1",
  how: "initial",
} satisfies CoordinatorAuthority;

const first = chained(genesis("mini"), {
  writer: "mini",
  seq: 1,
  hlc: event(1).hlc,
  events: [event(1)],
  receipts: [
    {
      key: "lease:r_1:implement:1:g1e1",
      digest: sha256("{}"),
      actor: { kind: "system", component: "scheduler" },
      events: [event(1).id],
    },
    // A Phase 1 receipt the migration carried over: a retry of its key still gets its answer.
    {
      key: "act:r_0:k_1",
      digest: sha256('{"actor":{},"body":{},"stream":"run:r_0"}'),
      actor: { kind: "user", id: "alice" },
      events: [],
      legacy: true,
    },
  ],
  queue: [{ op: "enqueue", row: { kind: "timer", key: "r_1:expiry", due: 1, body: "{}" } }],
  authority: { kind: "start", authority, baseline: { events: 0, receipts: 1, rows: 0 } },
});
// A commit with no event: a revert watch that found nothing still settles its outbox row, and a
// redelivery's attempt is recorded before it runs.
const second = chained(first.chain, {
  writer: "mini",
  seq: 2,
  hlc: "0001795424406000-0000000000-mini",
  events: [],
  queue: [
    { op: "finish", kind: "effect", key: "r_1:revert_watch:1@mini:1" },
    {
      op: "attempt",
      kind: "effect",
      key: "fx:r_1:comment@mini:1",
      attempt: { n: 2, incarnation: "i_7f3a", at: 1_795_424_406_000 },
      due: 1_795_424_436_000,
    },
  ],
  receipts: [
    {
      key: "outcome:r_1:implement:1:g1e1",
      digest: sha256('{"enriched":true}'),
      request: sha256('{"fence":{},"report":{},"worker":"alice-mbp"}'),
      actor: { kind: "system", component: "worker" },
      worker: "alice-mbp",
      events: [],
    },
  ],
});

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
  it("puts every route under one versioned prefix, the worker routes under theirs", () => {
    expect(SYNC_PREFIX).toBe(`/sync/v${SYNC_PROTOCOL}`);
    for (const route of Object.values(SYNC_ROUTES))
      expect(route.startsWith(`${SYNC_PREFIX}/`)).toBe(true);
    expect(new Set(Object.values(SYNC_ROUTES)).size).toBe(Object.keys(SYNC_ROUTES).length);
    for (const route of Object.values(WORKER_ROUTES))
      expect(route.startsWith(SYNC_ROUTES.worker)).toBe(true);
    expect(new Set(Object.values(WORKER_ROUTES)).size).toBe(Object.keys(WORKER_ROUTES).length);
  });

  it("maps the data plane to exact paths, never to the git session API", () => {
    const relay = (path: string): string | undefined => {
      const [, kind, ...rest] = path.split("/");
      if (`/${kind}/` === DATA_PLANE.model) {
        const [provider, ...tail] = rest;
        return (DATA_PLANE.modelProviders as readonly string[]).includes(provider ?? "")
          ? `/${provider}/${tail.join("/")}`
          : undefined;
      }
      if (`/${kind}/` === DATA_PLANE.git) {
        const [session, secret, ...service] = rest;
        const name = service.join("/").split("?")[0] ?? "";
        return session && secret && (DATA_PLANE.gitServices as readonly string[]).includes(name)
          ? `/${rest.join("/")}`
          : undefined;
      }
      return undefined;
    };
    expect(relay("/model/anthropic/v1/messages")).toBe("/anthropic/v1/messages");
    expect(relay("/git/s_1/secret/info/refs?service=git-upload-pack")).toBe(
      "/s_1/secret/info/refs?service=git-upload-pack",
    );
    expect(relay("/git/s_1/secret/git-receive-pack")).toBe("/s_1/secret/git-receive-pack");
    expect(relay("/git/sessions")).toBeUndefined();
    expect(relay("/git/sessions/s_1/pushes")).toBeUndefined();
    expect(relay("/model/other/v1")).toBeUndefined();
    expect(relay("/api/v0/runs")).toBeUndefined();
  });

  it("names its headers in lowercase, as transports deliver them", () => {
    for (const header of [NODE_HEADER, LEASE_HEADER, MEDIA_TYPE_HEADER]) {
      expect(header).toBe(header.toLowerCase());
      expect(header.startsWith("x-factory-")).toBe(true);
    }
  });

  it("keeps its limits sane", () => {
    expect(SYNC_LIMITS.pageCommits).toBeGreaterThan(0);
    expect(SYNC_LIMITS.pageBytes).toBeLessThanOrEqual(SYNC_LIMITS.requestBytes);
    // Every commit core writes fits a page; only a legacy one can need a stub.
    expect(SYNC_LIMITS.commitBytes).toBeLessThanOrEqual(SYNC_LIMITS.pageBytes);
    expect(SYNC_LIMITS.waitMs).toBeLessThan(60_000);
    // Core's default maximum peer skew is five minutes.
    expect(SYNC_LIMITS.skewMs).toBe(300_000);
  });

  it("chains each writer's commits, so equal positions with different content differ", () => {
    expect(first.chain).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(second.chain).not.toBe(first.chain);
    const { chain: _chain, ...body } = first;
    expect(chained(genesis("mini"), body).chain).toBe(first.chain);
    // The same seq with one changed byte: another chain, so a replica sees the fork.
    const forged = chained(genesis("mini"), { ...body, hlc: `${body.hlc.slice(0, -1)}x` });
    expect(forged.chain).not.toBe(first.chain);
    // The same content under another writer: another chain.
    expect(chained(genesis("workflow"), body).chain).not.toBe(first.chain);
  });

  it("uses the store's node id as the writer id, so every id it builds passes the validator", () => {
    // The longest node id the envelope allows, and the largest seq: still a valid event id.
    const longest = `n${"a".repeat(62)}`;
    expect(formatEventId(longest, Number.MAX_SAFE_INTEGER)).toBe(
      `${longest}:${Number.MAX_SAFE_INTEGER}`,
    );
    // A writer id derived from a node id (the first design's `<node>.e<epoch>`) could overflow
    // the validator, and could equal another node's id. Phase 2 derives none.
    expect(() => formatEventId(`${longest}.e2`, 1)).toThrow(RangeError);
    expect(authority.writer).toBe(event(1).node);
  });

  it("carries a page of commits and a handshake as JSON, with envelopes unchanged", async () => {
    for (const e of first.events) expect(validate("EventEnvelope", e).ok).toBe(true);
    const head: CommitRef = { writer: "mini", seq: 2, chain: second.chain };
    const page = { commits: [first, second], head, more: false, authority } satisfies LogPage;
    const hello = {
      protocol: SYNC_PROTOCOL,
      version: "0.2.0",
      roles: ["replica"],
      clock: Date.parse("2026-11-25T09:00:00Z"),
    } satisfies SyncHello;
    const log: SyncRoutes = {
      prefix: `${SYNC_PREFIX}/`,
      async handle(peer, request) {
        if (request.path === SYNC_ROUTES.hello) {
          const asked = JSON.parse(decoder.decode(request.body)) as SyncHello;
          const welcome = {
            protocol: SYNC_PROTOCOL,
            node: "mini",
            state: "coordinator",
            authority,
            head,
            granted: asked.roles.filter((r) => peer.roles.includes(r)),
            serverTime: asked.clock,
            maxSkewMs: SYNC_LIMITS.skewMs,
          } satisfies SyncWelcome;
          return json(200, { ok: true, value: welcome });
        }
        if (request.path.startsWith(SYNC_ROUTES.log)) {
          const after = new URL(request.path, "http://x").searchParams.get("after");
          if (after === "mini:9") {
            const refused = {
              ok: false,
              error: {
                code: "ahead",
                message: "this caller holds commits of mini this coordinator never wrote",
              },
            } satisfies SyncErrorBody;
            return json(409, refused);
          }
          return json(200, { ok: true, value: page });
        }
        const refused = {
          ok: false,
          error: { code: "not_found", message: "no" },
        } satisfies SyncErrorBody;
        return json(404, refused);
      },
    };
    const identity = {
      transport: "tailnet",
      node: "bob-mbp",
      key: "nStableNode1",
      roles: ["replica"],
      owner: { kind: "user", id: "bob.okafor" },
    } satisfies PeerIdentity;
    const transport = loopback([log], identity);
    const to: PeerAddress = { transport: "tailnet", host: "mini" };
    const said = await transport.request(to, {
      method: "POST",
      path: SYNC_ROUTES.hello,
      body: encoder.encode(JSON.stringify(hello)),
    });
    if (!said.ok) throw new Error(said.error.message);
    const welcome = JSON.parse(decoder.decode(said.value.body));
    expect(welcome).toMatchObject({
      ok: true,
      value: { state: "coordinator", authority: { epoch: 1 }, granted: ["replica"] },
    });
    const got = await transport.request(to, {
      method: "GET",
      path: `${SYNC_ROUTES.log}?limit=10`,
      timeoutMs: SYNC_LIMITS.waitMs + 5_000,
    });
    if (!got.ok) throw new Error(got.error.message);
    const received = JSON.parse(decoder.decode(got.value.body)) as { ok: true; value: LogPage };
    expect(received.value.commits).toEqual([first, second]);
    const settled = received.value.commits[1];
    expect(settled && "events" in settled ? settled.events : undefined).toEqual([]);
    const ahead = await transport.request(to, {
      method: "GET",
      path: `${SYNC_ROUTES.log}?after=mini:9&chain=${encodeURIComponent(second.chain)}`,
    });
    if (!ahead.ok) throw new Error(ahead.error.message);
    expect(ahead.value.status).toBe(409);
  });

  it("moves a commit too large for a page as a stub, fetched alone and checked by its chain", () => {
    // A legacy commit: one Phase 1 event bigger than a page.
    const big: EventEnvelope = {
      ...event(3),
      payload: { runId: "r_1", from: "queued", to: "provisioning", detail: "x".repeat(64) },
    };
    const large = chained(second.chain, {
      writer: "mini",
      seq: 3,
      hlc: big.hlc,
      events: [big],
      legacy: true,
    });
    const ref: CommitRef = { writer: "mini", seq: 3, chain: large.chain };
    const bytes = encoder.encode(canonical(large));
    const stub = { stub: true, ref, sizeBytes: bytes.byteLength } satisfies CommitStub;
    const page = wire({ commits: [stub], head: ref, more: false, authority } satisfies LogPage);
    expect(page.commits[0]).toEqual(stub);
    expect(SYNC_ROUTES.commit.replace(":writer", ref.writer).replace(":seq", `${ref.seq}`)).toBe(
      `${SYNC_PREFIX}/commits/mini/3`,
    );
    // The replica re-chains what it fetched: equal to the stub's ref, or it stops (`fork`).
    const fetched = JSON.parse(decoder.decode(bytes)) as LogCommit;
    const { chain: _chain, ...body } = fetched;
    expect(chained(second.chain, body).chain).toBe(stub.ref.chain);
    expect(fetched.legacy).toBe(true);
  });

  it("puts a lease's fence in one header, as JSON", () => {
    const fence = {
      stream: "run:r_1",
      holder: "alice-mbp",
      epoch: 3,
      generation: 1,
    } satisfies Fence;
    const header = { [LEASE_HEADER]: JSON.stringify(fence) };
    expect(JSON.parse(header[LEASE_HEADER] as string)).toEqual(fence);
  });

  it("describes callers by what the transport proved", () => {
    const callers = [
      { transport: "unix", declaredNode: "mini-worker", uid: 501 },
      { transport: "tailnet", declaredNode: "alice-mbp", remoteAddr: "100.64.0.7:41234" },
    ] satisfies TransportCaller[];
    expect(callers.map((c) => c.transport)).toEqual(["unix", "tailnet"]);
  });
});
