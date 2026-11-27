// Synthetic state changes following the v1beta1 event schema and Standard Webhooks spec.
import { describe, expect, it } from "vitest";
import {
  createWebhookSender,
  createWebhookVerifier,
  runWebhookDelivery,
  type WebhookDelivery,
} from "../src/index.ts";
import { withReceiver } from "./loopback.ts";

const nowMs = 1_700_000_000_000;
const secret = new TextEncoder().encode("test-token-webhook-secret");
const vector = {
  "webhook-id": "msg_1",
  "webhook-timestamp": "1700000000",
  "webhook-signature": "v1,9UjkfeU7NgXNE/WNf5vMGgpkyQfeJcuFOc7iqBU6XoQ=",
};
const delivery: WebhookDelivery = { id: "msg_1", body: '{"a":1}' };

describe("Webhook receiver verification", () => {
  it("verifies an independent HMAC vector and checks every signed component", async () => {
    const verify = await createWebhookVerifier(secret);
    const check = (headers: Record<string, string>, body: string) =>
      verify(new Headers(headers), new TextEncoder().encode(body), nowMs);
    expect(await check(vector, delivery.body)).toEqual({
      ok: true,
      id: "msg_1",
      timestamp: 1_700_000_000,
    });
    expect(await check(vector, '{"a": 1}')).toMatchObject({
      ok: false,
      error: "invalid_signature",
    });
    expect(await check({ ...vector, "webhook-id": "msg_2" }, delivery.body)).toMatchObject({
      ok: false,
      error: "invalid_signature",
    });
    expect(
      await check({ ...vector, "webhook-timestamp": "1700000001" }, delivery.body),
    ).toMatchObject({ ok: false, error: "invalid_signature" });
    expect(
      await check(
        { ...vector, "webhook-signature": `v2,ignored ${vector["webhook-signature"]}` },
        delivery.body,
      ),
    ).toMatchObject({ ok: true });
  });

  it("accepts up to eight candidate signatures", async () => {
    const verify = await createWebhookVerifier(secret);
    for (const n of [8, 9]) {
      const headers = new Headers({
        ...vector,
        "webhook-signature": Array(n).fill(vector["webhook-signature"]).join(" "),
      });
      expect((await verify(headers, new TextEncoder().encode(delivery.body), nowMs)).ok).toBe(
        n === 8,
      );
    }
  });

  it("rejects past and future deliveries outside the replay window", async () => {
    const verify = await createWebhookVerifier(secret);
    const headers = new Headers(vector);
    const body = new TextEncoder().encode(delivery.body);
    expect(await verify(headers, body, nowMs + 300_000)).toMatchObject({ ok: true });
    for (const now of [nowMs + 301_000, nowMs - 301_000]) {
      expect(await verify(headers, body, now)).toEqual({ ok: false, error: "outside_window" });
    }
  });
});

describe("Webhook sending", () => {
  it("projects stable keys synchronously for committed events and destinations", () => {
    const event = {
      id: "node:1" as const,
      type: "run.status_changed" as const,
      occurredAt: "2023-11-14T22:13:20.000Z",
      payload: {
        runId: "run-1",
        from: "running",
        to: "blocked",
        reason: "gate_failed",
        detail: "internal detail",
      } as const,
    };
    const projected = runWebhookDelivery("receiver-1", event);
    expect(JSON.parse(projected?.body ?? "")).toEqual({
      type: "run.status_changed",
      timestamp: event.occurredAt,
      data: { runId: "run-1", from: "running", to: "blocked", reason: "gate_failed" },
    });
    expect(runWebhookDelivery("receiver-1", event)).toEqual(projected);
    expect(runWebhookDelivery("receiver-2", event)?.id).not.toBe(projected?.id);
    expect(runWebhookDelivery("receiver-1", { ...event, id: "node:2" })?.id).not.toBe(
      projected?.id,
    );
    const created = runWebhookDelivery("receiver-1", {
      id: "node:3",
      type: "run.created",
      occurredAt: event.occurredAt,
      payload: { runId: "run-2" },
    });
    expect(JSON.parse(created?.body ?? "").data).toEqual({ runId: "run-2", to: "queued" });
    expect(
      runWebhookDelivery("receiver-1", { ...event, type: "gate.result_recorded" }),
    ).toBeUndefined();
  });

  it("signs every attempt, preserves the delivery ID and backs off on retryable errors", async () => {
    const seen: { headers: Headers; body: Buffer }[] = [];
    const statuses = [503, 429, 200];
    const verify = await createWebhookVerifier(secret);
    await withReceiver(
      (request, response, body) => {
        const headers = new Headers();
        for (let i = 0; i < request.rawHeaders.length; i += 2) {
          const name = request.rawHeaders[i];
          const value = request.rawHeaders[i + 1];
          if (name && value) headers.append(name, value);
        }
        seen.push({ headers, body });
        response.writeHead(statuses.shift() ?? 500).end();
      },
      async (endpoint) => {
        let time = nowMs;
        const sleeps: number[] = [];
        const recorded: number[] = [];
        const sender = await createWebhookSender({
          loopbackTest: true,
          endpoint,
          secret,
          transport: fetch,
          clock: {
            now: () => time,
            sleep: async (ms) => {
              sleeps.push(ms);
              time += ms;
            },
          },
        });
        expect(sender.guarantee).toBe("at_least_once");
        expect(
          await sender.deliver(delivery, async (attempt) => {
            expect(seen).toHaveLength(attempt - 1);
            recorded.push(attempt);
          }),
        ).toEqual({ ok: true });
        expect(recorded).toEqual([1, 2, 3]);
        expect(sleeps).toEqual([1000, 2000]);
        expect(seen[0]?.headers.get("webhook-signature")).toBe(vector["webhook-signature"]);
        expect(seen.map(({ headers }) => headers.get("webhook-timestamp"))).toEqual([
          "1700000000",
          "1700000001",
          "1700000003",
        ]);
        for (const { headers, body } of seen) {
          expect(headers.get("idempotency-key")).toBe(delivery.id);
          expect(body.toString()).toBe(delivery.body);
          expect(await verify(headers, body, time)).toMatchObject({ ok: true, id: delivery.id });
        }
      },
    );
  });

  it("stops after five transport failures and does not retry terminal HTTP errors", async () => {
    const waits: number[] = [];
    let failure: "transport" | "http" = "transport";
    const sender = await createWebhookSender({
      endpoint: "https://example.test/webhook",
      secret,
      transport: async () => {
        if (failure === "transport") throw new Error("lost response");
        return new Response(null, { status: 403 });
      },
      clock: {
        now: () => nowMs,
        sleep: async (delay) => {
          waits.push(delay);
        },
      },
    });
    const recorded: number[] = [];
    const record = async (attempt: number) => {
      recorded.push(attempt);
    };
    expect(await sender.deliver(delivery, record)).toEqual({
      ok: false,
      error: { code: "webhook_transport" },
      retryable: false,
    });
    expect(recorded).toEqual([1, 2, 3, 4, 5]);
    expect(waits).toEqual([1000, 2000, 4000, 8000]);
    failure = "http";
    expect(await sender.attempt(delivery, 1)).toEqual({
      ok: false,
      error: { code: "webhook_http", status: 403 },
      retryable: false,
    });
  });
});
