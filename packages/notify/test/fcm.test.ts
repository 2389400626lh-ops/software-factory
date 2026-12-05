import { generateKeyPairSync, verify } from "node:crypto";
import { expect, it } from "vitest";
import { createFcmDriver, type NotificationTransport } from "../src/index.ts";

const keys = generateKeyPairSync("rsa", { modulusLength: 2048 });
const options = {
  privateKey: keys.privateKey.export({ format: "pem", type: "pkcs8" }).toString(),
  clientEmail: "test@example.invalid",
  projectId: "test-project",
};
const device = {
  token: "test-token-device",
  platform: "android",
  environment: "production",
  userId: "u",
  workspaceId: "w",
  deviceId: "d",
  deviceSessionId: "s",
  registeredAt: "",
  registrationId: "reg",
} as const;
const payload = { v: 1, workspaceId: "w", runId: "r_123", kind: "blocked" } as const;
const tokenUri = "https://oauth2.googleapis.com/token";

it("exchanges an RS256 assertion, shares the grant and refreshes sixty seconds before expiry", async () => {
  let now = 100_000;
  const grants: Request[] = [];
  const sends: Request[] = [];
  const transport: NotificationTransport = async (url, init) => {
    const request = new Request(url.href, init);
    if (url.href === tokenUri) {
      grants.push(request);
      return Response.json({ access_token: `test-token-${grants.length}`, expires_in: 3600 });
    }
    sends.push(request);
    return new Response(null);
  };
  const driver = createFcmDriver({ ...options, transport, now: () => now });
  await Promise.all([driver.send(device, payload), driver.send(device, payload)]);
  now += 3539_000;
  expect(await driver.send(device, payload)).toEqual({ ok: true });
  expect(grants).toHaveLength(1);
  now += 1000;
  expect(await driver.send(device, payload)).toEqual({ ok: true });
  expect(grants).toHaveLength(2);
  const form = new URLSearchParams(await grants[0]?.text());
  expect(form.get("grant_type")).toBe("urn:ietf:params:oauth:grant-type:jwt-bearer");
  const [header = "", claims = "", signature = ""] = (form.get("assertion") ?? "").split(".");
  expect(JSON.parse(Buffer.from(header, "base64url").toString())).toEqual({
    alg: "RS256",
    typ: "JWT",
  });
  expect(JSON.parse(Buffer.from(claims, "base64url").toString())).toEqual({
    iss: options.clientEmail,
    scope: "https://www.googleapis.com/auth/firebase.messaging",
    aud: tokenUri,
    iat: 100,
    exp: 3700,
  });
  expect(
    verify(
      "sha256",
      Buffer.from(`${header}.${claims}`),
      keys.publicKey,
      Buffer.from(signature, "base64url"),
    ),
  ).toBe(true);
  expect(sends[0]?.url).toBe("https://fcm.googleapis.com/v1/projects/test-project/messages:send");
  expect(sends[0]?.headers.get("authorization")).toBe("Bearer test-token-1");
  expect(sends[3]?.headers.get("authorization")).toBe("Bearer test-token-2");
  expect(await sends[0]?.json()).toEqual({
    message: {
      token: device.token,
      notification: { title: "Factory", body: "Run blocked — action needed" },
      data: { payload: JSON.stringify(payload) },
      android: { priority: "HIGH" },
    },
  });
});

it("requires the exact FCM detail before pruning and preserves transient failures", async () => {
  for (const [status, errorCode, pruneToken, retryable] of [
    [404, "UNREGISTERED", true, false],
    [404, "NOT_FOUND", false, false],
    [400, "INVALID_ARGUMENT", false, false],
    [429, "", false, true],
    [503, "", false, true],
  ] as const) {
    const driver = createFcmDriver({
      ...options,
      transport: async (url) =>
        url.href === tokenUri
          ? Response.json({ access_token: "test-token-grant", expires_in: 3600 })
          : Response.json({ error: { details: [{ errorCode }] } }, { status }),
    });
    expect(await driver.send(device, payload)).toMatchObject({ ok: false, pruneToken, retryable });
  }
});

it("does not prune a 404 without an UNREGISTERED detail errorCode", async () => {
  const driver = createFcmDriver({
    ...options,
    transport: async (url) =>
      url.href === tokenUri
        ? Response.json({ access_token: "test-token-grant", expires_in: 3600 })
        : Response.json({ error: { status: "NOT_FOUND" } }, { status: 404 }),
  });
  expect(await driver.send(device, payload)).toMatchObject({
    ok: false,
    pruneToken: false,
    retryable: false,
  });
});

it("rejects extra application data before requesting any credentials", async () => {
  let calls = 0;
  const driver = createFcmDriver({
    ...options,
    transport: async () => {
      calls++;
      return new Response(null);
    },
  });
  const invalid = { ...payload, title: "private workspace" };
  expect(await driver.send(device, invalid)).toMatchObject({ ok: false, retryable: false });
  expect(calls).toBe(0);
});
