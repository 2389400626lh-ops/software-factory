// Synthetic notifications and loopback push service following RFC 8030 and RFC 8291.
import { mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { deliveryEndpoint } from "../src/bytes.ts";
import {
  createFilePushSubscriptions,
  createVapidSigner,
  createWebPushNotifier,
} from "../src/index.ts";
import { withReceiver } from "./loopback.ts";
import { receiver } from "./push-fixture.ts";

const notification = {
  userId: "alice.user",
  runId: "run-1",
  itemId: "item-1",
  kind: "question" as const,
};

async function withStore(test: (path: string) => Promise<void>) {
  const directory = mkdtempSync(join(tmpdir(), "sf-p2-25-push-"));
  try {
    await test(join(directory, "subscriptions.json"));
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

describe("Web Push delivery", () => {
  it("refuses private literal endpoints before registering a browser", async () => {
    await withStore(async (path) => {
      const store = createFilePushSubscriptions(path);
      for (const endpoint of [
        "http://127.0.0.1",
        ...[
          "127.0.0.1",
          "[::1]",
          "169.254.169.254",
          "10.0.0.1",
          "100.64.0.1",
          "172.31.0.1",
          "192.168.2.1",
          "[fd01::3]",
          "[fe80::2]",
          "[::ffff:192.168.1.2]",
          "198.19.1.1",
          "[2002::1]",
          "[2001:db8::1]",
        ].map((host) => `https://${host}`),
      ]) {
        expect(() => deliveryEndpoint(endpoint)).toThrow();
        await expect(store.put("alice.user", { endpoint, keys: receiver })).rejects.toThrow();
      }
      expect(store.list("alice.user")).toEqual([]);
      for (const host of ["8.8.8.8", "[2606:4700:4700::1111]", "push.example.test"]) {
        expect(deliveryEndpoint(`https://${host}`).hostname).toBe(host);
      }
    });
  });

  it("caps subscriptions per user while allowing replacement at the limit", async () => {
    await withStore(async (path) => {
      const store = createFilePushSubscriptions(path);
      const put = (id: string, i: number) =>
        store.put(id, { endpoint: `https://push.example.test/${i}`, keys: receiver });
      await Promise.all(Array.from({ length: 16 }, (_, i) => put("alice.user", i)));
      await expect(put("alice.user", 16)).rejects.toThrow();
      await put("dev.user", 16);
      await put("alice.user", 0);
      expect(store.list("alice.user")).toHaveLength(16);
      expect(store.list("dev.user")).toHaveLength(1);
    });
  });

  it("keeps older registrations manageable and bounds each delivery", async () => {
    await withStore(async (path) => {
      const rows = Array.from({ length: 17 }, (_, i) => ({
        userId: notification.userId,
        endpoint: `https://push.example.test/${i}`,
        registrationId: String(i),
        keys: receiver,
      }));
      writeFileSync(path, JSON.stringify(rows));
      const store = createFilePushSubscriptions(path);
      expect(store.list(notification.userId)).toHaveLength(17);
      let sends = 0;
      const notifier = createWebPushNotifier({
        subscriptions: store,
        vapid: { publicKey: "unused", authorization: async () => "test-vapid" },
        transport: async () => {
          sends++;
          return new Response(null, { status: 201 });
        },
      });
      expect(await notifier.deliver(notification)).toEqual({ ok: true });
      expect(sends).toBe(16);
    });
  });

  it("persists subscriptions by user and removes 404 and 410 registrations", async () => {
    const requests: {
      path: string | undefined;
      body: Buffer;
      encoding: unknown;
      authorization: unknown;
      ttl: unknown;
    }[] = [];
    await withReceiver(
      (request, response, body) => {
        requests.push({
          path: request.url,
          body,
          encoding: request.headers["content-encoding"],
          authorization: request.headers.authorization,
          ttl: request.headers.ttl,
        });
        response.writeHead(Number(request.url?.slice(1))).end();
      },
      async (origin) => {
        await withStore(async (path) => {
          const store = createFilePushSubscriptions(path, { loopbackTest: true });
          for (const status of [201, 404, 410, 503])
            await store.put(notification.userId, {
              endpoint: `${origin}/${status}`,
              keys: receiver,
            });
          await store.put("dev.user", { endpoint: `${origin}/202`, keys: receiver });
          const reopened = createFilePushSubscriptions(path);
          expect(statSync(path).mode & 0o777).toBe(0o600);
          expect(reopened.list(notification.userId)).toHaveLength(4);

          const pair = await crypto.subtle.generateKey(
            { name: "ECDSA", namedCurve: "P-256" },
            true,
            ["sign", "verify"],
          );
          const vapid = await createVapidSigner({
            loopbackTest: true,
            privateKey: await crypto.subtle.exportKey("jwk", pair.privateKey),
            subject: "mailto:push@example.test",
          });
          const notifier = createWebPushNotifier({
            loopbackTest: true,
            subscriptions: reopened,
            vapid,
            transport: fetch,
          });
          expect(notifier.guarantee).toBe("at_least_once");
          expect(await notifier.deliver(notification)).toEqual({
            ok: false,
            error: { code: "push_http", status: 503 },
            retryable: true,
          });
          expect(requests.map(({ path }) => path).sort()).toEqual(["/201", "/404", "/410", "/503"]);
          for (const request of requests) {
            expect(request.encoding).toBe("aes128gcm");
            expect(request.authorization).toMatch(/^vapid t=.+, k=.+$/);
            expect(request.ttl).toBe("60");
            expect(request.body[20]).toBe(65);
            expect(request.body.includes("alice.user")).toBe(false);
          }
          expect(
            new Set(requests.map(({ body }) => body.subarray(0, 16).toString("hex"))).size,
          ).toBe(4);
          expect(reopened.list(notification.userId).map(({ endpoint }) => endpoint)).toEqual([
            `${origin}/201`,
            `${origin}/503`,
          ]);
          expect(reopened.list("dev.user")).toHaveLength(1);
        });
      },
    );
  });

  it("preserves a fresh registration when an older request reports expiration", async () => {
    await withStore(async (path) => {
      const store = createFilePushSubscriptions(path);
      const subscription = { endpoint: "https://push.example.test/push", keys: receiver };
      const previous = await store.put(notification.userId, subscription);
      const notifier = createWebPushNotifier({
        subscriptions: store,
        vapid: { publicKey: "unused", authorization: async () => "test-vapid" },
        transport: async () => {
          await store.put(notification.userId, subscription);
          return new Response(null, { status: 410 });
        },
      });
      expect(await notifier.deliver(notification)).toEqual({ ok: true });
      expect(store.list(notification.userId)).toHaveLength(1);
      expect(store.list(notification.userId)[0]?.registrationId).not.toBe(previous.registrationId);
    });
  });
});
