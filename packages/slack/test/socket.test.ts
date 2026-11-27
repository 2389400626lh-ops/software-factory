import { afterEach, describe, expect, it } from "vitest";
import {
  type AckDecision,
  createSocketModeClient,
  type Envelope,
  type SocketModeEvent,
  type SocketModeOptions,
  slackWebApi,
  socketUrlAllowed,
} from "../src/index.ts";
import {
  APP_TOKEN,
  BOT_TOKEN,
  fakeClock,
  fakeSocketModeServer,
  fakeWebApi,
  gate,
  until,
} from "./fake-slack.ts";
import { slashCommand } from "./fixtures.ts";

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const task of cleanup.splice(0).reverse()) await task();
});

async function harness(
  handle: SocketModeOptions["handle"],
  options: Partial<SocketModeOptions> & { hello?: boolean } = {},
) {
  const server = await fakeSocketModeServer({ hello: options.hello ?? true });
  const web = await fakeWebApi(server.url);
  const clock = fakeClock();
  const events: SocketModeEvent[] = [];
  const api = slackWebApi({ appToken: APP_TOKEN, botToken: BOT_TOKEN, baseUrl: web.baseUrl });
  const client = createSocketModeClient({
    openConnection: api.openConnection,
    handle,
    clock,
    random: () => 0.5,
    onEvent: (e) => events.push(e),
    ...options,
  });
  cleanup.push(async () => {
    await client.stop();
    await web.close();
    await server.close();
  });
  return { server, web, clock, events, client };
}

const acked = (e: SocketModeEvent) => e.kind === "acked";

describe("Socket Mode client", () => {
  it("opens the connection with the app token and waits for hello", async () => {
    const { server, web, client } = await harness(async () => ({ ack: true }));
    client.start();
    await until(() => client.connected, "hello");
    const [open] = web.callsTo("apps.connections.open");
    expect(open?.authorization).toBe(`Bearer ${APP_TOKEN}`);
    expect(server.connections[0]?.path).toMatch(/^\/link\/\?ticket=test-ticket-1$/);
  });

  it("acknowledges only after the handler has recorded the delivery, and within the deadline", async () => {
    const recorded = gate<AckDecision>();
    const seen: Envelope[] = [];
    const { server, events, client } = await harness(async (envelope) => {
      seen.push(envelope);
      return recorded.promise;
    });
    client.start();
    await until(() => client.connected, "hello");
    const conn = server.connections[0];
    if (!conn) throw Error("no connection");
    const envelope = slashCommand("U0SAM99", "fix the build", { envelopeId: "test-env-ack" });
    conn.send(envelope);
    await until(() => seen.length === 1, "handler call");
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(conn.received).toEqual([]);
    recorded.open({ ack: true, payload: { response_type: "ephemeral", text: "Got it" } });
    await until(() => conn.received.length === 1, "ack");
    expect(conn.received[0]).toEqual({
      envelope_id: "test-env-ack",
      payload: { response_type: "ephemeral", text: "Got it" },
    });
    expect(events.find(acked)).toMatchObject({ late: false, elapsedMs: 0 });
  });

  it("reports an acknowledgement later than 3 s as late, and omits a payload Slack didn't ask for", async () => {
    const recorded = gate<AckDecision>();
    const { server, events, client, clock } = await harness(() => recorded.promise);
    client.start();
    await until(() => client.connected, "hello");
    const conn = server.connections[0];
    if (!conn) throw Error("no connection");
    conn.send({
      ...slashCommand("U0SAM99", "x"),
      envelope_id: "test-env-late",
      accepts_response_payload: false,
    });
    await new Promise((resolve) => setTimeout(resolve, 30));
    clock.advance(3500);
    recorded.open({ ack: true, payload: { text: "ignored" } });
    await until(() => conn.received.length === 1, "ack");
    expect(conn.received[0]).toEqual({ envelope_id: "test-env-late" });
    expect(events.find(acked)).toMatchObject({ late: true, elapsedMs: 3500 });
  });

  it("doesn't acknowledge when intake fails, so Slack's redelivery is handled again", async () => {
    let calls = 0;
    const { server, events, client } = await harness(async () =>
      ++calls === 1 ? { ack: false, reason: "intake: unavailable" } : { ack: true },
    );
    client.start();
    await until(() => client.connected, "hello");
    const conn = server.connections[0];
    if (!conn) throw Error("no connection");
    const envelope = slashCommand("U0SAM99", "x", { envelopeId: "test-env-retry" });
    conn.send(envelope);
    await until(() => events.some((e) => e.kind === "not_acked"), "refusal");
    expect(conn.received).toEqual([]);
    conn.send({ ...envelope, retry_attempt: 1, retry_reason: "timeout" });
    await until(() => conn.received.length === 1, "ack of the redelivery");
    expect(calls).toBe(2);
  });

  it("handles a duplicate envelope id once and acknowledges both copies", async () => {
    const recorded = gate<AckDecision>();
    let calls = 0;
    const { server, client } = await harness(() => {
      calls++;
      return recorded.promise;
    });
    client.start();
    await until(() => client.connected, "hello");
    const conn = server.connections[0];
    if (!conn) throw Error("no connection");
    const envelope = slashCommand("U0SAM99", "x", { envelopeId: "test-env-dup" });
    conn.send(envelope);
    conn.send(envelope);
    await new Promise((resolve) => setTimeout(resolve, 50));
    recorded.open({ ack: true });
    await until(() => conn.received.length === 2, "two acks");
    expect(calls).toBe(1);
    expect(conn.received).toEqual([
      { envelope_id: "test-env-dup" },
      { envelope_id: "test-env-dup" },
    ]);
  });

  it("treats a handler that throws as unacknowledged", async () => {
    const { server, events, client } = await harness(async () => {
      throw Error("coordinator down");
    });
    client.start();
    await until(() => client.connected, "hello");
    server.connections[0]?.send(slashCommand("U0SAM99", "x", { envelopeId: "test-env-throw" }));
    await until(() => events.some((e) => e.kind === "not_acked"), "refusal");
    expect(server.connections[0]?.received).toEqual([]);
  });

  it("reconnects at once on refresh_requested, answering the old socket's envelopes before closing it", async () => {
    const recorded = gate<AckDecision>();
    const { server, web, client, clock } = await harness(() => recorded.promise);
    client.start();
    await until(() => client.connected, "hello");
    const old = server.connections[0];
    if (!old) throw Error("no connection");
    old.send(slashCommand("U0SAM99", "x", { envelopeId: "test-env-inflight" }));
    await new Promise((resolve) => setTimeout(resolve, 30));
    old.send({
      type: "disconnect",
      reason: "refresh_requested",
      debug_info: { host: "applink-test" },
    });
    await until(() => server.connections.length === 2, "second connection");
    expect(web.callsTo("apps.connections.open")).toHaveLength(2);
    expect(clock.pending()).not.toContain(750); // no backoff for a requested refresh
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(old.closed).toBe(false); // still answering its envelope
    recorded.open({ ack: true });
    await until(() => old.received.length === 1, "ack on the old socket");
    await until(() => old.closed, "old socket closed");
    expect(client.connected).toBe(true);
  });

  it("connects anew before a warned disconnect, and survives the old socket closing", async () => {
    const { server, client } = await harness(async () => ({ ack: true }));
    client.start();
    await until(() => client.connected, "hello");
    const old = server.connections[0];
    old?.send({ type: "disconnect", reason: "warning", debug_info: { host: "applink-test" } });
    await until(() => server.connections.length === 2 && client.connected, "new connection");
    await until(() => old?.closed === true, "old socket closed");
    const current = server.connections[1];
    current?.send(slashCommand("U0SAM99", "x", { envelopeId: "test-env-after" }));
    await until(() => current?.received.length === 1, "ack on the new socket");
  });

  it("keeps one pending attempt when a requested refresh fails and the old socket then closes", async () => {
    const { server, web, client, clock } = await harness(async () => ({ ack: true }));
    client.start();
    await until(() => client.connected, "hello");
    web.queue("apps.connections.open", 500, { ok: false });
    server.connections[0]?.send({ type: "disconnect", reason: "refresh_requested" });
    await until(() => clock.pending().includes(750), "retry");
    server.connections[0]?.close();
    await until(() => server.connections[0]?.closed === true, "old socket closed");
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(web.callsTo("apps.connections.open")).toHaveLength(2);
    clock.advance(750);
    await until(() => client.connected && server.connections.length === 2, "reconnected");
    expect(web.callsTo("apps.connections.open")).toHaveLength(3);
  });

  it("reconnects a dropped socket with exponential backoff, reset by hello", async () => {
    const { server, web, client, clock, events } = await harness(async () => ({ ack: true }));
    client.start();
    await until(() => client.connected, "hello");
    server.connections[0]?.drop();
    await until(() => events.some((e) => e.kind === "retry_scheduled"), "retry");
    expect(clock.pending()).toEqual([750]); // 1 s × 2^0 × (0.5 + 0.5/2)
    web.queue("apps.connections.open", 500, { ok: false });
    clock.advance(750);
    await until(() => clock.pending().length === 1, "second retry");
    expect(clock.pending()).toEqual([1500]);
    web.queue("apps.connections.open", 200, { ok: false, error: "service_unavailable" });
    clock.advance(1500);
    await until(() => clock.pending()[0] === 3000, "third retry");
    clock.advance(3000);
    await until(() => client.connected && server.connections.length === 2, "reconnected");
    server.connections[1]?.drop();
    await until(() => clock.pending()[0] === 750, "backoff reset after hello");
    expect(events.filter((e) => e.kind === "retry_scheduled").map((e) => e.reason)).toEqual([
      expect.stringMatching(/^socket closed/),
      "apps.connections.open: http_500",
      "apps.connections.open: service_unavailable",
      expect.stringMatching(/^socket closed/),
    ]);
  });

  it("waits at least Retry-After when apps.connections.open is rate-limited", async () => {
    const { web, client, clock } = await harness(async () => ({ ack: true }));
    web.queue(
      "apps.connections.open",
      429,
      { ok: false, error: "ratelimited" },
      { "retry-after": "20" },
    );
    client.start();
    await until(() => clock.pending().length === 1, "retry");
    expect(clock.pending()).toEqual([20_000]);
  });

  it("closes a connection that never says hello and tries again", async () => {
    const { server, client, clock } = await harness(async () => ({ ack: true }), {
      hello: false,
      helloTimeoutMs: 10_000,
    });
    client.start();
    await until(
      () => server.connections.length === 1 && clock.pending().includes(10_000),
      "connection",
    );
    clock.advance(10_000);
    await until(() => server.connections[0]?.closed === true, "closed");
    await until(() => clock.pending().includes(750), "retry");
    expect(client.connected).toBe(false);
  });

  it("stops on link_disabled and on an auth error that retrying can't fix", async () => {
    const first = await harness(async () => ({ ack: true }));
    first.client.start();
    await until(() => first.client.connected, "hello");
    first.server.connections[0]?.send({ type: "disconnect", reason: "link_disabled" });
    await until(() => first.events.some((e) => e.kind === "stopped"), "stopped");
    await until(() => first.server.connections[0]?.closed === true, "closed");
    expect(first.clock.pending()).toEqual([]);
    expect(first.web.callsTo("apps.connections.open")).toHaveLength(1);

    const second = await harness(async () => ({ ack: true }));
    second.web.queue("apps.connections.open", 200, { ok: false, error: "invalid_auth" });
    second.client.start();
    await until(() => second.events.some((e) => e.kind === "stopped"), "stopped");
    const stopped = second.events.find((e) => e.kind === "stopped");
    expect(stopped).toEqual({ kind: "stopped", reason: "apps.connections.open: invalid_auth" });
    expect(JSON.stringify(second.events)).not.toContain("test-token");
  });

  it("accepts wss anywhere and ws only on loopback", () => {
    expect(socketUrlAllowed("wss://wss-primary.slack.com/link/?ticket=x")).toBe(true);
    expect(socketUrlAllowed("ws://127.0.0.1:1234/link")).toBe(true);
    expect(socketUrlAllowed("ws://wss-primary.slack.com/link")).toBe(false);
    expect(socketUrlAllowed("https://slack.com")).toBe(false);
    expect(socketUrlAllowed("not a url")).toBe(false);
  });
});
