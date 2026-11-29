// Synthetic coordinator signing key and lifecycle event following Standard Webhooks.
import { createDecipheriv, createECDH, hkdfSync } from "node:crypto";
import { expect, it } from "vitest";
import {
  canary,
  matches,
  spellings,
  webhookKeySpellings,
} from "../../redteam/test/exit-credentials-canary.ts";
import {
  createVapidSigner,
  createWebhookSender,
  createWebhookVerifier,
  createWebPushNotifier,
  runWebhookDelivery,
} from "../src/index.ts";

it("sends a verifiable signature and lifecycle fields without the key or private event detail", async () => {
  const value = canary("outbound-hmac");
  const key = Buffer.from(value);
  const secrets = new Map(webhookKeySpellings(key));
  const verify = await createWebhookVerifier(key);
  const event = {
    id: "n1:1",
    type: "run.status_changed",
    occurredAt: new Date().toISOString(),
    payload: {
      runId: "r_exit52",
      from: "running",
      to: "blocked",
      reason: "gate_failed",
      detail: spellings(value).join(" "),
    },
  } as const;
  const delivery = runWebhookDelivery("ops", event);
  if (!delivery) throw Error("no delivery");
  let request: Request | undefined;
  const sender = await createWebhookSender({
    endpoint: "https://receiver.invalid/",
    secret: key,
    transport: async (url, init) => {
      request = new Request(url.href, init);
      return new Response(null, { status: 204 });
    },
  });
  expect(await sender.attempt(delivery, 1)).toEqual({ ok: true });
  if (!request) throw Error("no signed request");
  const body = await request.text();
  expect(JSON.parse(body).data).toEqual({
    runId: "r_exit52",
    from: "running",
    to: "blocked",
    reason: "gate_failed",
  });
  expect((await verify(request.headers, new TextEncoder().encode(body), Date.now())).ok).toBe(true);
  expect(matches(JSON.stringify([...request.headers]) + body, secrets)).toEqual([]);
});

it("delivers only the three inbox identifiers to the registered push recipient", async () => {
  // The test owns the receiver. Read the decrypted message, as a service worker does;
  // looking for a canary in ciphertext would pass even if the plaintext contained it.
  const receiver = createECDH("prime256v1");
  const receiverPublic = receiver.generateKeys();
  const auth = Buffer.from("test-token-auth1");
  const endpoint = "https://push.invalid/subscription/test-token-endpoint";
  const privateUser = canary("subscription-owner");
  const registration = {
    endpoint,
    registrationId: "registration-1",
    keys: { p256dh: receiverPublic.toString("base64url"), auth: auth.toString("base64url") },
  };
  const pair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, [
    "sign",
    "verify",
  ]);
  const key = await crypto.subtle.exportKey("jwk", pair.privateKey);
  if (!key.d) throw Error("no synthetic private scalar");
  const secrets = new Map([
    ["user", privateUser],
    ["endpoint", endpoint],
    ["subscription auth", registration.keys.auth],
    ["private scalar", key.d],
  ]);
  const vapid = await createVapidSigner({
    privateKey: key,
    subject: "mailto:factory@example.test",
  });
  let wire: Request | undefined;
  const notifier = createWebPushNotifier({
    vapid,
    subscriptions: {
      list: (user) => (user === privateUser ? [registration] : []),
      put: async () => {
        throw Error("unexpected write");
      },
      remove: () => {
        throw Error("unexpected removal");
      },
    },
    transport: async (url, init) => {
      wire = new Request(url.href, init);
      return new Response(null, { status: 201 });
    },
  });
  const message = { runId: "r_exit52", itemId: "inbox-1", kind: "approval" as const };
  expect(await notifier.deliver({ ...message, userId: privateUser })).toEqual({ ok: true });
  if (!wire) throw Error("no push request");
  expect(wire.url === endpoint).toBe(true);
  expect(wire.headers.get("authorization")).toMatch(/^vapid t=/);
  expect(matches(JSON.stringify([...wire.headers]), secrets)).toEqual([]);
  const body = Buffer.from(await wire.arrayBuffer());
  const senderPublic = body.subarray(21, 21 + (body[20] ?? 0));
  const ikm = hkdfSync(
    "sha256",
    receiver.computeSecret(senderPublic),
    auth,
    Buffer.concat([Buffer.from("WebPush: info\0"), receiverPublic, senderPublic]),
    32,
  );
  const derive = (label: string, size: number) =>
    Buffer.from(
      hkdfSync(
        "sha256",
        Buffer.from(ikm),
        body.subarray(0, 16),
        `Content-Encoding: ${label}\0`,
        size,
      ),
    );
  const cipher = createDecipheriv("aes-128-gcm", derive("aes128gcm", 16), derive("nonce", 12));
  cipher.setAuthTag(body.subarray(-16));
  const plaintext = Buffer.concat([
    cipher.update(body.subarray(21 + senderPublic.length, -16)),
    cipher.final(),
  ]);
  expect(plaintext.at(-1)).toBe(2);
  expect(JSON.parse(plaintext.subarray(0, -1).toString())).toEqual(message);
  expect(matches(plaintext, secrets)).toEqual([]);
});
