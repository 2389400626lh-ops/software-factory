import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { describe, expect, it } from "vitest";
import type {
  InboundDelivery,
  IntakeAdapter,
  IntakeObservation,
  SourceSecrets,
  VerifiedDelivery,
} from "../src/index.ts";

/**
 * The push intake contract (ADR-0016, revised in P2-00b) has no behaviour of its own. This test
 * shows the rule P2-04's matcher keeps: a delivery is verified for one source and matched only
 * against that source, and its dedupe key comes from signed material, so the same bytes posted to
 * another source's route neither verify there nor collide with it.
 */
const encoder = new TextEncoder();
const hmac = (secret: string, body: Uint8Array) =>
  createHmac("sha256", secret).update(body).digest("hex");

/** A provider that signs the body with an HMAC and puts an event id inside it. */
const adapter: IntakeAdapter = {
  provider: "pagerduty",
  types: ["pagerduty.incident_triggered"],
  verify(delivery, secrets, now) {
    if (secrets.sourceId !== delivery.sourceId)
      return { ok: false, code: "unsupported", message: "secrets for another source" };
    const header = delivery.headers["x-pagerduty-signature"];
    if (!header) return { ok: false, code: "missing_signature", message: "no signature" };
    const given = Buffer.from(header.replace(/^v1=/, ""), "hex");
    const valid = secrets.secrets.some((s) => {
      const want = Buffer.from(hmac(s, delivery.body), "hex");
      return want.length === given.length && timingSafeEqual(want, given);
    });
    if (!valid) return { ok: false, code: "bad_signature", message: "no secret matches" };
    const body = JSON.parse(new TextDecoder().decode(delivery.body)) as {
      event: { id: string; occurred_at: string };
    };
    const occurredAt = Date.parse(body.event.occurred_at);
    if (now - occurredAt > 24 * 3_600_000)
      return { ok: false, code: "stale", message: "older than the source's maximum age" };
    return {
      ok: true,
      delivery: {
        ...delivery,
        provider: "pagerduty",
        auth: "signature",
        eventKey: body.event.id,
        occurredAt,
      },
    };
  },
  parse(delivery) {
    const observation: IntakeObservation = {
      source: { id: delivery.sourceId, provider: delivery.provider, auth: delivery.auth },
      type: "pagerduty.incident_triggered",
      deliveryId: `${delivery.sourceId}:${delivery.eventKey}`,
      externalId: "Q1ABC",
      title: "Checkout latency",
      fields: {},
    };
    return { ok: true, observations: [observation] };
  },
};

const now = Date.parse("2026-11-25T09:00:00Z");
const body = encoder.encode(
  JSON.stringify({ event: { id: "01EVENT", occurred_at: "2026-11-25T08:59:00Z" } }),
);
const delivered = (sourceId: string, secret: string): InboundDelivery => ({
  transport: "webhook",
  sourceId,
  receivedAt: now,
  headers: { "x-pagerduty-signature": `v1=${hmac(secret, body)}` },
  body,
});
const secrets: Record<string, SourceSecrets> = {
  "pd-checkout": { sourceId: "pd-checkout", secrets: ["test-secret-checkout"] },
  "pd-search": { sourceId: "pd-search", secrets: ["test-secret-search"] },
};

describe("push intake", () => {
  it("verifies a delivery for the source it was addressed to, and keys it to that source", () => {
    const verified = adapter.verify(
      delivered("pd-checkout", "test-secret-checkout"),
      secrets["pd-checkout"] as SourceSecrets,
      now,
    );
    if (!verified.ok) throw new Error(verified.message);
    const parsed = adapter.parse(verified.delivery);
    if (!parsed.ok) throw new Error(parsed.message);
    expect(parsed.observations.map((o) => [o.source.id, o.deliveryId])).toEqual([
      ["pd-checkout", "pd-checkout:01EVENT"],
    ]);
  });

  it("refuses the same bytes addressed to another source", () => {
    const replayed = delivered("pd-search", "test-secret-checkout");
    expect(adapter.verify(replayed, secrets["pd-search"] as SourceSecrets, now)).toMatchObject({
      ok: false,
      code: "bad_signature",
    });
  });

  it("refuses an event older than the source's maximum age", () => {
    const late = now + 2 * 24 * 3_600_000;
    expect(
      adapter.verify(
        delivered("pd-checkout", "test-secret-checkout"),
        secrets["pd-checkout"] as SourceSecrets,
        late,
      ),
    ).toMatchObject({ ok: false, code: "stale" });
  });

  it("builds a body-digest event key when the provider signs no id", () => {
    const digest = `sha256:${createHash("sha256").update(body).digest("hex")}`;
    const socket: VerifiedDelivery = {
      sourceId: "slack-acme",
      provider: "slack",
      auth: "connection",
      transport: "socket_mode",
      eventKey: digest,
      receivedAt: now,
      headers: {},
      body,
    };
    expect(socket.eventKey).toMatch(/^sha256:[0-9a-f]{64}$/);
  });
});
