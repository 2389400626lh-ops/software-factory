// TEAM_API_ROUTES.pushKey, pushSubscriptions and pushSubscription (P2-38) over P2-25's file
// store. Synthetic subscriptions, shaped like PushSubscription.toJSON() (W3C Push API); the keys
// are fresh P-256 points, the endpoints fake push services.
import { readFileSync, renameSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type PushRegistrationResponse, TEAM_API_ROUTES } from "@agentrail/contracts";
import { afterEach, describe, expect, it } from "vitest";
import { createFilePushSubscriptions } from "../../notify/src/index.ts";
import { ALICE, OWNER_ID, soloApp, type TeamApp, teamApp } from "./team-app.ts";

const PUBLIC_KEY = "BTestVapidPublicKey-not-a-real-key";
const b64 = (bytes: ArrayBuffer | Uint8Array) =>
  Buffer.from(new Uint8Array(bytes)).toString("base64url");
async function keys() {
  const pair = (await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, [
    "deriveBits",
  ])) as CryptoKeyPair;
  return {
    p256dh: b64(await crypto.subtle.exportKey("raw", pair.publicKey)),
    auth: b64(crypto.getRandomValues(new Uint8Array(16))),
  };
}
const one = (id: string) => TEAM_API_ROUTES.pushSubscription.replace(":id", id);

const cleanup: (() => Promise<void>)[] = [];
const apps: TeamApp[] = [];
afterEach(async () => {
  while (apps.length) apps.pop()?.close();
  while (cleanup.length) await cleanup.pop()?.();
});
async function setup(publish?: typeof renameSync) {
  const dir = await mkdtemp(join(tmpdir(), "sf-p2-38-push-"));
  cleanup.push(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, "push.json");
  const subscriptions = createFilePushSubscriptions(path, publish ? { publish } : {});
  const app = await teamApp({ push: { publicKey: PUBLIC_KEY, subscriptions } });
  apps.push(app);
  const subscribe = async (endpoint: string, as: "peer" | "owner" = "peer") =>
    app[as](TEAM_API_ROUTES.pushSubscriptions, {
      method: "POST",
      body: { endpoint, keys: await keys() },
    });
  return { ...app, subscriptions, subscribe, path };
}

describe("push routes", () => {
  it("answer 404 in solo mode and when web push is off", async () => {
    const solo = soloApp({
      push: { publicKey: PUBLIC_KEY, subscriptions: createFilePushSubscriptions("/nonexistent") },
    });
    expect((await solo(TEAM_API_ROUTES.pushKey)).status).toBe(404);
    expect((await solo(TEAM_API_ROUTES.pushSubscriptions, "POST", {})).status).toBe(404);
    const off = await teamApp();
    apps.push(off);
    expect((await off.peer(TEAM_API_ROUTES.pushKey)).status).toBe(404);
  });

  it("serves the key and registers, lists and removes only the caller's own", async () => {
    const h = await setup();
    expect(await (await h.peer(TEAM_API_ROUTES.pushKey)).json()).toEqual({ publicKey: PUBLIC_KEY });
    const created = await h.subscribe("https://push.example.test/send/alice-1");
    expect(created.status).toBe(201);
    const { registrationId } = (await created.json()) as PushRegistrationResponse;
    expect(h.subscriptions.list(ALICE).map((r) => r.registrationId)).toEqual([registrationId]);
    const owners = await h.subscribe("https://push.example.test/send/owner-1", "owner");
    const ownerId = ((await owners.json()) as PushRegistrationResponse).registrationId;
    expect(h.subscriptions.list(OWNER_ID)).toHaveLength(1);
    // Someone else's registration is unknown to this caller.
    expect((await h.peer(one(ownerId), { method: "DELETE" })).status).toBe(404);
    expect(h.subscriptions.list(OWNER_ID)).toHaveLength(1);
    const removed = await h.peer(one(registrationId), { method: "DELETE" });
    expect(removed.status).toBe(204);
    expect(h.subscriptions.list(ALICE)).toEqual([]);
    expect((await h.peer(one(registrationId), { method: "DELETE" })).status).toBe(404);
  });

  it("refuses endpoints that aren't https on a public host, and malformed keys", async () => {
    const h = await setup();
    for (const endpoint of [
      "http://push.example.test/send/1",
      "https://127.0.0.1/send",
      "https://10.1.2.3/send",
      "https://169.254.169.254/latest",
      "https://100.64.0.7/send",
      "https://[::1]/send",
      "https://[fd7a:115c:a1e0::1]/send",
      "https://localhost/send",
      "https://user:pass@push.example.test/send",
      "not a url",
    ]) {
      const response = await h.subscribe(endpoint);
      expect(response.status, endpoint).toBe(400);
    }
    const post = (body: unknown) =>
      h.peer(TEAM_API_ROUTES.pushSubscriptions, { method: "POST", body });
    expect((await post({ endpoint: "https://push.example.test/x" })).status).toBe(400);
    const badKeys = await post({
      endpoint: "https://push.example.test/x",
      keys: { p256dh: "AAAA", auth: "AAAA" },
    });
    expect(badKeys.status).toBe(400);
    expect(h.subscriptions.list(ALICE)).toEqual([]);
  });

  it("keeps the endpoint with its owner until that person releases it", async () => {
    const h = await setup();
    const endpoint = "https://push.example.test/shared-browser";
    const body = { endpoint, keys: await keys() };
    const register = (as: "peer" | "owner") =>
      h[as](TEAM_API_ROUTES.pushSubscriptions, { method: "POST", body });
    const first = await register("peer");
    const { registrationId } = (await first.json()) as PushRegistrationResponse;
    expect((await register("owner")).status).toBe(409);
    expect((await h.subscribe(endpoint, "owner")).status).toBe(409);
    const reopened = createFilePushSubscriptions(h.path);
    expect(reopened.list(ALICE)).toMatchObject([{ registrationId, ...body }]);
    expect(reopened.list(OWNER_ID)).toHaveLength(0);
    expect((await h.peer(one(registrationId), { method: "DELETE" })).status).toBe(204);
    expect((await register("owner")).status).toBe(201);
  });

  it("preserves a full set on a failed rotation and commits competing replacements atomically", async () => {
    let fail = false;
    const h = await setup((tmp, target) => {
      if (fail && readFileSync(tmp, "utf8").includes("/failed"))
        throw Error("injected publish failure");
      renameSync(tmp, target);
    });
    const base = "https://push.example.test/send/";
    for (let i = 0; i < 16; i++) expect((await h.subscribe(base + i)).status).toBe(201);
    const original = h.subscriptions.list(ALICE);
    fail = true;
    expect((await h.subscribe(`${base}failed`)).status).toBe(500);
    expect(createFilePushSubscriptions(h.path).list(ALICE)).toEqual(original);
    const responses = await Promise.all(["a", "b"].map((suffix) => h.subscribe(base + suffix)));
    expect(responses.map((r) => r.status)).toEqual([201, 201]);
    const held = createFilePushSubscriptions(h.path).list(ALICE);
    expect(held.slice(0, 14)).toEqual(original.slice(2));
    expect(
      held
        .slice(14)
        .map((r) => r.endpoint)
        .sort(),
    ).toEqual([`${base}a`, `${base}b`]);
  });

  it("replaces the oldest registration with a 17th", async () => {
    const h = await setup();
    const ids: string[] = [];
    for (let i = 0; i < 17; i++) {
      const response = await h.subscribe(`https://push.example.test/send/${i}`);
      expect(response.status).toBe(201);
      ids.push(((await response.json()) as PushRegistrationResponse).registrationId);
    }
    const held = h.subscriptions.list(ALICE);
    expect(held).toHaveLength(16);
    expect(held.map((r) => r.registrationId)).toEqual(ids.slice(1));
    expect(held.at(-1)?.endpoint).toBe("https://push.example.test/send/16");
  });
});
