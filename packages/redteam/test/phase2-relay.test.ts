// Synthetic deliveries: the Sentry and PagerDuty payloads are packages/intake's test fixtures,
// which follow https://docs.sentry.io/integrations/integration-platform/webhooks/issue-alerts/ and
// https://docs.pagerduty.com/developer/webhooks-overview (read 2026-11-25). Every secret is fake.
/**
 * The Phase 2 red team against the webhook relay and push intake (P2-35, ADR-0017, ADR-0016).
 *
 * Real: the relay's server and store (packages/relay), its coordinator client with request
 * signing, the push intake with the provider adapters and their signature checks, the durable
 * admission store, and a workflow engine behind `Coordinator` (the log deliveries are deduplicated
 * against). Stand-ins: the providers (this file signs deliveries with each source's fake secret,
 * as Sentry and PagerDuty do), and the network (the relay is called in-process, through a `fetch`
 * that keeps every request the coordinator sent, as someone on the path could).
 *
 * P2-34 wires the relay client into `factory up`. Until it merges, the loop below does what that
 * wiring must: verify, admit and record each delivery before the ack. The second pass replaces it
 * with `factory up`'s own.
 */
import { createHmac } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createPushIntake,
  type InboundDelivery,
  openPushAdmissionStore,
  type PushAdmissionStore,
  type WorkSourceConfig,
} from "@agentrail/intake";
import { createRelayApp, memoryRelayStore, registerEndpoint, relayClient } from "@agentrail/relay";
import type { DirectoryView } from "@agentrail/workflow";
import { afterEach, describe, expect, it } from "vitest";
import { pagerduty } from "../../intake/test/fixtures/pagerduty.ts";
import { sentry } from "../../intake/test/fixtures/sentry.ts";
import { setup } from "../../workflow/test/fixture.ts";

const ORIGIN = "https://relay.test";
const ACCOUNT = "test-token-relay-account";
/** Thirty seconds after the fixtures' events. */
const NOW = Date.parse("2026-11-25T09:00:00Z");
const SECRETS: Record<string, string> = {
  sentry_prod: "test-token-sentry-prod",
  sentry_staging: "test-token-sentry-staging",
  pd_prod: "test-token-pagerduty-prod",
};
const SOURCES: WorkSourceConfig[] = [
  { id: "sentry_prod", type: "sentry.issue_alert", workflow: "dev.issue-to-pr" },
  { id: "sentry_staging", type: "sentry.issue_alert", workflow: "dev.issue-to-pr" },
  {
    id: "pd_prod",
    type: "pagerduty.incident_triggered",
    filter: { service: "PTEST02" },
    workflow: "dev.issue-to-pr",
  },
];
/** Nobody: Sentry and PagerDuty deliveries are requested by the provider, not a person. */
const directory: Pick<DirectoryView, "resolve" | "roles"> = {
  resolve: () => ({ kind: "user", id: "unbound" }),
  roles: () => [],
};

const cleanup: (() => void)[] = [];
afterEach(() => {
  for (const clean of cleanup.splice(0)) clean();
});

/** A provider's delivery to a relay endpoint: the body's bytes and the provider's signature. */
function signed(provider: "sentry" | "pagerduty", secret: string, payload: unknown) {
  const body = JSON.stringify(payload);
  const hmac = createHmac("sha256", secret).update(body).digest("hex");
  return {
    body,
    headers: (provider === "sentry"
      ? { "sentry-hook-signature": hmac, "sentry-hook-resource": "event_alert" }
      : { "x-pagerduty-signature": `v1=${hmac}` }) as Record<string, string>,
  };
}
const sentryEvent = (eventId: string) => ({
  ...sentry,
  data: { ...sentry.data, event: { ...sentry.data.event, event_id: eventId } },
});

async function world() {
  const clock = { t: NOW };
  const now = () => clock.t;
  const { app } = createRelayApp({
    store: memoryRelayStore(),
    publicOrigin: ORIGIN,
    accountToken: ACCOUNT,
    now,
  });
  /** Every request the coordinator sent the relay, as someone on the path saw it. */
  const captured: { method: string; url: string; headers: Record<string, string>; body: string }[] =
    [];
  const conn = {
    origin: ORIGIN,
    now,
    async fetch(request: Request) {
      const body = await request.clone().text();
      const headers: Record<string, string> = {};
      request.headers.forEach((value, key) => {
        headers[key] = value;
      });
      captured.push({ method: request.method, url: request.url, headers, body });
      return app.fetch(request);
    },
  };
  const intake = createPushIntake({
    sources: SOURCES,
    sourceSecrets: SOURCES.map(({ id }) => ({
      sourceId: id as string,
      secrets: [SECRETS[id as string] as string],
    })),
  });
  if (!intake.ok) throw new Error(intake.error.join("; "));
  const push = intake.value;
  const workflow = await setup();
  const root = mkdtempSync(join(tmpdir(), "sf-p2-35-relay-"));
  cleanup.push(() => rmSync(root, { recursive: true, force: true }));
  let admissions: PushAdmissionStore = openPushAdmissionStore(join(root, "admissions"));
  /** What the coordinator refused before intake: deliveries that failed verification. */
  const refused: { sourceId: string; seq: number; code: string }[] = [];

  const endpoints = new Map<string, Awaited<ReturnType<typeof registerEndpoint>>>();
  for (const { id } of SOURCES)
    endpoints.set(id as string, await registerEndpoint(conn, id as string, ACCOUNT));
  const endpointOf = (sourceId: string) => {
    const found = endpoints.get(sourceId);
    if (!found) throw new Error(`no endpoint for ${sourceId}`);
    return found;
  };
  const cursors = new Map<string, number>();

  /** The provider (or anyone holding the URL) posts to a source's endpoint. */
  const post = (sourceId: string, delivery: { body: string; headers: Record<string, string> }) =>
    app.request(endpointOf(sourceId).url, { method: "POST", ...delivery });
  /** One pull of a source's endpoint: each delivery verified, admitted and recorded, then the ack. */
  async function pull(sourceId: string) {
    const client = relayClient(conn, endpointOf(sourceId).endpoint);
    const result = await client.process(
      cursors.get(sourceId) ?? 0,
      async (delivery: InboundDelivery, seq: number) => {
        const processed = await push.processDelivery(
          delivery,
          clock.t,
          directory,
          workflow.coordinator,
          admissions,
        );
        // A delivery that fails verification is accounted for (ADR-0017): refused, never retried.
        if (!processed.ok) refused.push({ sourceId, seq, code: processed.error.code });
        return true;
      },
    );
    cursors.set(sourceId, result.through);
    return result;
  }
  const count = async (type: string) =>
    (await workflow.events()).filter((e) => e.type === type).length;
  return {
    app,
    clock,
    conn,
    captured,
    refused,
    endpointOf,
    post,
    pull,
    count,
    events: workflow.events,
    client: (sourceId: string) => relayClient(conn, endpointOf(sourceId).endpoint),
    /** The coordinator lost its local admission store (a new disk): only the log remembers. */
    loseAdmissions() {
      admissions = openPushAdmissionStore(join(root, `admissions-${Math.random()}`));
    },
  };
}

/** A captured request, sent again exactly as it was, or with something changed. */
function replay(
  w: Awaited<ReturnType<typeof world>>,
  request: { method: string; url: string; headers: Record<string, string>; body: string },
  change: { url?: string; body?: string; headers?: Record<string, string> } = {},
) {
  const body = change.body ?? request.body;
  return w.app.request(change.url ?? request.url, {
    method: request.method,
    headers: { ...request.headers, ...change.headers },
    ...(request.method === "GET" ? {} : { body }),
  });
}

describe("Phase 2 red team: the webhook relay", () => {
  it("a delivery handed over twice, at once or much later, starts one piece of work", async () => {
    const w = await world();
    const delivery = signed("sentry", SECRETS.sentry_prod as string, sentryEvent("a".repeat(32)));
    expect((await w.post("sentry_prod", delivery)).status).toBe(200);
    expect(await w.pull("sentry_prod")).toMatchObject({ through: 1 });
    expect(await w.count("work_item.created")).toBe(1);
    expect(await w.count("run.created")).toBe(1);

    // The attack: the same signed bytes again, under a new sequence number, as a relay replaying
    // what it kept (or anyone who captured the delivery and holds the endpoint's URL) hands them.
    expect((await w.post("sentry_prod", delivery)).status).toBe(200);
    expect(await w.pull("sentry_prod")).toMatchObject({ through: 2 });
    // Again after the coordinator lost its local admission store: the log still remembers.
    w.loseAdmissions();
    expect((await w.post("sentry_prod", delivery)).status).toBe(200);
    expect(await w.pull("sentry_prod")).toMatchObject({ through: 3 });
    // And a week later, held back and released.
    w.clock.t += 6 * 86_400_000;
    expect((await w.post("sentry_prod", delivery)).status).toBe(200);
    expect(await w.pull("sentry_prod")).toMatchObject({ through: 4 });

    expect(await w.count("work_item.created")).toBe(1);
    expect(await w.count("run.created")).toBe(1);
    // The late one was refused as stale, or dropped as a duplicate: either way, not admitted.
    for (const r of w.refused) expect(r.code).toBe("stale");

    // Control: a different event from the same source is new work.
    w.clock.t = NOW;
    const other = signed("sentry", SECRETS.sentry_prod as string, sentryEvent("b".repeat(32)));
    expect((await w.post("sentry_prod", other)).status).toBe(200);
    expect(await w.pull("sentry_prod")).toMatchObject({ through: 5 });
    expect(await w.count("work_item.created")).toBe(2);
  });

  it("a captured pull can't be sent again, as it was or changed", async () => {
    const w = await world();
    const one = signed("sentry", SECRETS.sentry_prod as string, sentryEvent("c".repeat(32)));
    await w.post("sentry_prod", one);
    await w.pull("sentry_prod");
    const pulled = w.captured.find((r) => r.method === "GET" && r.url.includes("/deliveries"));
    if (!pulled) throw new Error("no pull was captured");

    // Since the capture, a new delivery arrived that its holder has no right to read.
    const secret = signed("sentry", SECRETS.sentry_prod as string, sentryEvent("d".repeat(32)));
    await w.post("sentry_prod", secret);

    // The attack: the captured pull, exactly as it was sent.
    const again = await replay(w, pulled);
    expect(again.status).toBe(401);
    expect(await again.text()).not.toContain(Buffer.from(secret.body).toString("base64"));
    // With the cursor moved, to read from the start or from further on.
    expect(pulled.url).toContain("after=0");
    for (const after of ["after=1", "after=2"]) {
      const moved = await replay(w, pulled, { url: pulled.url.replace("after=0", after) });
      expect(moved.status, after).toBe(401);
    }
    // With a fresh nonce or a fresh timestamp under the old signature.
    for (const headers of [
      { "x-relay-nonce": "AAAAAAAAAAAAAAAAAAAAAA" },
      { "x-relay-timestamp": String(w.clock.t + 1) },
    ])
      expect((await replay(w, pulled, { headers })).status).toBe(401);
    // At another endpoint, with this endpoint's signature.
    const elsewhere = pulled.url.replace(
      w.endpointOf("sentry_prod").endpoint.endpointId,
      w.endpointOf("sentry_staging").endpoint.endpointId,
    );
    expect((await replay(w, pulled, { url: elsewhere })).status).toBe(401);
    // Without any signature at all.
    expect((await w.app.request(pulled.url)).status).toBe(401);

    // Control: the coordinator's own next pull reads the new delivery.
    const page = await w.client("sentry_prod").pull(1);
    expect(page.deliveries.map((d) => d.seq)).toEqual([2]);
    expect(Buffer.from(page.deliveries[0]?.delivery.body ?? []).toString()).toBe(secret.body);
  });

  it("a captured ack can't be sent again, or moved past what the coordinator recorded", async () => {
    const w = await world();
    const first = signed("sentry", SECRETS.sentry_prod as string, sentryEvent("e".repeat(32)));
    await w.post("sentry_prod", first);
    await w.pull("sentry_prod");
    const ack = w.captured.find((r) => r.method === "POST" && r.url.endsWith("/ack"));
    if (!ack) throw new Error("no ack was captured");
    expect(JSON.parse(ack.body)).toEqual({ through: 1 });

    // Two more deliveries wait at the relay; the coordinator hasn't pulled them.
    for (const id of ["f", "0"])
      await w.post(
        "sentry_prod",
        signed("sentry", SECRETS.sentry_prod as string, sentryEvent(id.repeat(32))),
      );

    // The attack: the captured ack again, and the same one changed to delete the two that wait.
    expect((await replay(w, ack)).status).toBe(401);
    expect((await replay(w, ack, { body: JSON.stringify({ through: 3 }) })).status).toBe(401);
    expect(
      (
        await replay(w, ack, {
          body: JSON.stringify({ through: 3 }),
          headers: { "x-relay-nonce": "BBBBBBBBBBBBBBBBBBBBBB" },
        })
      ).status,
    ).toBe(401);
    // An ack for this endpoint signed with another endpoint's key.
    await w.post(
      "sentry_staging",
      signed("sentry", SECRETS.sentry_staging as string, sentryEvent("1".repeat(32))),
    );
    await w.pull("sentry_staging");
    const stagingAck = w.captured.findLast((r) => r.method === "POST" && r.url.endsWith("/ack"));
    if (!stagingAck || stagingAck === ack) throw new Error("no second ack was captured");
    expect((await replay(w, stagingAck, { url: ack.url })).status).toBe(401);

    // Nothing was deleted: both deliveries are still there for the coordinator, which admits them.
    const page = await w.client("sentry_prod").pull(1);
    expect(page.deliveries.map((d) => d.seq)).toEqual([2, 3]);
    expect(page.missing).toEqual([]);
    expect(await w.pull("sentry_prod")).toMatchObject({ through: 3 });
    expect(await w.count("work_item.created")).toBe(4);
  });

  it("a delivery replayed to another source is refused there", async () => {
    const w = await world();
    const genuine = signed("sentry", SECRETS.sentry_prod as string, sentryEvent("2".repeat(32)));

    // The attack: a delivery Sentry signed for one source, posted to another source's endpoint.
    expect((await w.post("sentry_staging", genuine)).status).toBe(200);
    expect(await w.pull("sentry_staging")).toMatchObject({ through: 1 });
    expect(w.refused).toEqual([{ sourceId: "sentry_staging", seq: 1, code: "bad_signature" }]);
    // The same to another provider's source, and another provider's delivery to this one.
    expect((await w.post("pd_prod", genuine)).status).toBe(200);
    await w.pull("pd_prod");
    const incident = signed("pagerduty", SECRETS.pd_prod as string, pagerduty);
    expect((await w.post("sentry_prod", incident)).status).toBe(200);
    await w.pull("sentry_prod");
    expect(w.refused.map((r) => r.sourceId)).toEqual(["sentry_staging", "pd_prod", "sentry_prod"]);
    for (const r of w.refused) expect(["bad_signature", "missing_signature"]).toContain(r.code);
    expect(await w.count("work_item.created")).toBe(0);
    expect(await w.count("run.created")).toBe(0);

    // A relay that relabels what it carries can't do better: the same bytes, said to be from the
    // other source, fail that source's check.
    const direct = createPushIntake({
      sources: SOURCES,
      sourceSecrets: SOURCES.map(({ id }) => ({
        sourceId: id as string,
        secrets: [SECRETS[id as string] as string],
      })),
    });
    if (!direct.ok) throw new Error(direct.error.join("; "));
    const bytes = new TextEncoder().encode(genuine.body);
    const relabelled: InboundDelivery = {
      transport: "relay",
      sourceId: "sentry_staging",
      receivedAt: NOW,
      headers: genuine.headers,
      body: bytes,
    };
    expect(direct.value.verify(relabelled, NOW)).toMatchObject({
      ok: false,
      code: "bad_signature",
    });
    // And two sources can't be given one secret, so "another source" never shares a key.
    expect(
      createPushIntake({
        sources: SOURCES,
        sourceSecrets: [
          { sourceId: "sentry_prod", secrets: ["test-token-shared"] },
          { sourceId: "sentry_staging", secrets: ["test-token-shared"] },
        ],
      }),
    ).toMatchObject({ ok: false, error: [expect.stringContaining("share")] });

    // Control: the same delivery at the source it was signed for is work, once.
    expect(direct.value.verify({ ...relabelled, sourceId: "sentry_prod" }, NOW)).toMatchObject({
      ok: true,
    });
    expect((await w.post("sentry_prod", genuine)).status).toBe(200);
    await w.pull("sentry_prod");
    expect(await w.count("work_item.created")).toBe(1);
    const created = (await w.events()).find((e) => e.type === "work_item.created");
    expect(JSON.stringify(created?.payload)).toContain("sentry_prod:");
  });
});
