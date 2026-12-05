import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import {
  createApnsDriver,
  createFileMobileDeviceTokenStore,
  createMemoryMobileDeviceTokenStore,
  createMobilePushNotifier,
  type MobileDeviceRegistration,
} from "../src/index.ts";

const device: MobileDeviceRegistration = {
  userId: "user-one",
  workspaceId: "w",
  deviceId: "phone",
  deviceSessionId: "session-one",
  platform: "ios",
  environment: "production",
  token: "test-token-device",
};
const notification = {
  userId: device.userId,
  workspaceId: "w",
  runId: "r_123",
  kind: "approval",
  approvalId: "approval",
  itemId: "private-inbox-item",
} as const;

it("moves all workspace registrations on takeover, respects environment and removes a revoked session", () => {
  const store = createMemoryMobileDeviceTokenStore();
  store.register(device);
  store.register({ ...device, workspaceId: "another" });
  store.register({ ...device, deviceId: "tablet", environment: "sandbox" });
  expect(store.listForUser(device.userId)).toHaveLength(3);
  const shared = { ...device, userId: "user-two", deviceSessionId: "session-two" };
  store.register(shared);
  store.register({ ...shared, workspaceId: "another" });
  expect(store.listForUser(device.userId).map((r) => r.environment)).toEqual(["sandbox"]);
  expect(store.listForUser(shared.userId)).toHaveLength(2);
  store.removeBySession(shared.deviceSessionId);
  expect(store.listForUser(shared.userId)).toEqual([]);
  expect(store.listForUser(device.userId)).toHaveLength(1);
});

it("persists private registrations, evicts the oldest across workspaces and removes scoped devices", () => {
  const dir = mkdtempSync(join(tmpdir(), "mobile-push-"));
  try {
    const path = join(dir, "tokens.json");
    const store = createFileMobileDeviceTokenStore(path, 2);
    store.register(device);
    store.register({ ...device, deviceId: "tablet", token: "test-token-other" });
    store.register({ ...device, workspaceId: "other" });
    const reopened = createFileMobileDeviceTokenStore(path, 2);
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(reopened.listForUser(device.userId).map((r) => r.deviceId)).toEqual(["tablet", "phone"]);
    reopened.removeByDevice(device.userId, "other", "phone");
    expect(store.listForUser(device.userId).map((r) => r.deviceId)).toEqual(["tablet"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it("delivers opaque APNs alerts only within the requested workspace and prunes the bounced registration", async () => {
  const tokens = createMemoryMobileDeviceTokenStore();
  for (const [id, workspaceId] of [
    ["ok", "w"],
    ["bounce", "w"],
    ["skip", "other"],
  ] as const)
    tokens.register({ ...device, deviceId: id, workspaceId, token: `test-token-${id}` });
  const requests: Request[] = [];
  const apns = createApnsDriver({
    privateKey: generateKeyPairSync("ec", { namedCurve: "prime256v1" })
      .privateKey.export({ format: "pem", type: "pkcs8" })
      .toString(),
    keyId: "test-key",
    teamId: "test-team",
    bundleId: "test.bundle",
    transport: async (url, init) => {
      requests.push(new Request(url.href, init));
      return url.pathname.endsWith("bounce")
        ? Response.json({ reason: "Unregistered" }, { status: 410 })
        : new Response(null);
    },
  });
  const notifier = createMobilePushNotifier({ tokens, apns });
  expect(notifier.channel).toBe("mobile_push");
  expect(notifier.guarantee).toBe("at_least_once");
  expect(await notifier.deliver(notification)).toEqual({ ok: true });
  expect(requests.map((r) => r.url.split("/").at(-1)).sort()).toEqual([
    "test-token-bounce",
    "test-token-ok",
  ]);
  for (const request of requests)
    expect(await request.json()).toMatchObject({
      payload: {
        v: 1,
        workspaceId: "w",
        runId: "r_123",
        kind: "approval",
        approvalId: "approval",
      },
    });
  expect(tokens.listForUser(device.userId).map((r) => r.deviceId)).toEqual(["ok", "skip"]);
  expect(await notifier.deliver({ ...notification, workspaceId: "empty" })).toEqual({ ok: true });
  const { workspaceId: _, ...missing } = notification;
  expect(await notifier.deliver(missing)).toMatchObject({ ok: false, retryable: false });
  expect(requests).toHaveLength(2);
});

it("dispatches Android using the configured environments and keeps a replacement on a late bounce", async () => {
  const tokens = createMemoryMobileDeviceTokenStore();
  const android = { ...device, platform: "android" } as const;
  tokens.register(android);
  tokens.register({ ...device, environment: "sandbox", deviceId: "tablet" });
  const replacement = { ...android, userId: "user-two", deviceSessionId: "new-session" };
  const notifier = createMobilePushNotifier({
    tokens,
    allowedEnvironments: ["production"],
    fcm: {
      async send() {
        tokens.register(replacement);
        return { ok: false, error: { code: "unregistered" }, retryable: false, pruneToken: true };
      },
    },
  });
  expect(await notifier.deliver(notification)).toMatchObject({
    ok: false,
    error: { code: "unregistered" },
    retryable: false,
  });
  expect(tokens.listForUser(replacement.userId)).toHaveLength(1);
  expect(tokens.listForUser(device.userId)).toHaveLength(1);
});
