import { MOBILE_WORKSPACE_HEADER, HOSTED_MOBILE_ROUTES as routes } from "@agentrail/contracts";
import { describe, expect, it } from "vitest";
import { createMobileAuthController, normalizeServerOrigin } from "../src/auth/controller.ts";
import { createMemorySessionStorage } from "../src/model/session-store.ts";

const serverOrigin = "https://factory.example";
const timestamp = "2026-12-04T12:30:00Z";
const workspaces = [
  { id: "one", name: "One", slug: "one", role: "reviewer" },
  { id: "two", name: "Two", slug: "two", role: "owner" },
] as const;
const user = { id: "user", email: "person@example.com", name: "Person", createdAt: timestamp };
const tokens = {
  deviceSessionId: "current",
  accessToken: "test-token-access",
  refreshToken: "test-token-refresh",
  expiresAt: timestamp,
};
const rotated = {
  ...tokens,
  accessToken: "test-token-next-access",
  refreshToken: "test-token-next-refresh",
};
const login = {
  serverOrigin,
  email: user.email,
  password: "test-password",
  deviceName: "Test phone",
  platform: "ios",
} as const;

function setup() {
  const storage = createMemorySessionStorage();
  const requests: { path: string; init: RequestInit }[] = [];
  const revoked = new Set<string>();
  let logoutFails = false;
  let expired = false;
  let nextId = 0;
  let signedOut = 0;
  const options: Parameters<typeof createMobileAuthController>[0] = {
    storage,
    generateDeviceId: () => `test-device-${++nextId}`,
    onSignedOut: () => {
      signedOut++;
    },
    fetch: async (url, init) => {
      const path = new URL(url).pathname;
      requests.push({ path, init });
      if (path === routes.login || path === routes.refresh) {
        if (expired) return Response.json({ error: "Expired" }, { status: 401 });
        return Response.json({
          ...(path === routes.login ? tokens : rotated),
          user,
          workspaces,
          activeWorkspace: workspaces[0],
        });
      }
      if (path === routes.logout) {
        if (logoutFails) throw new Error("Offline");
        return Response.json({ ok: true });
      }
      if (path === routes.sessions) {
        if (expired) return Response.json({ error: "Expired" }, { status: 401 });
        return Response.json({
          sessions: ["current", "remote"]
            .filter((id) => !revoked.has(id))
            .map((id) => ({
              deviceSessionId: id,
              deviceId: `test-device-${id}`,
              deviceName: id,
              platform: "ios",
              createdAt: timestamp,
              lastUsedAt: timestamp,
            })),
        });
      }
      if (init.method === "DELETE") {
        revoked.add(path.slice(path.lastIndexOf("/") + 1));
        return Response.json({ ok: true });
      }
      return Response.json([]);
    },
  };
  return {
    storage,
    requests,
    controller: createMobileAuthController(options),
    restart: () => createMobileAuthController(options),
    offlineLogout: () => {
      logoutFails = true;
    },
    expire: () => {
      expired = true;
    },
    signOutCount: () => signedOut,
  };
}

describe("mobile auth", () => {
  it("accepts only HTTPS origins or explicitly enabled HTTP loopback", () => {
    expect(normalizeServerOrigin(" https://factory.example/ ")).toBe(serverOrigin);
    expect(normalizeServerOrigin("http://127.0.0.1:7347", true)).toBe("http://127.0.0.1:7347");
    for (const url of [
      "http://127.0.0.1:7347",
      "http://factory.example",
      "https://a@factory.example",
      "https://factory.example/path",
      "https://factory.example/?",
      "https://factory.example/../",
      "https://factory.example/#",
    ])
      expect(normalizeServerOrigin(url)).toBeUndefined();
    expect(normalizeServerOrigin("http://127.1", true)).toBeUndefined();
  });

  it("signs in and reuses the installation ID after sign-out", async () => {
    const { controller, storage, requests } = setup();
    await controller.hydrate();
    expect((await controller.signIn(login)).ok).toBe(true);
    expect(controller.getSnapshot()).toMatchObject({
      status: "signed_in",
      user,
      activeWorkspace: workspaces[0],
    });
    expect(await storage.load()).toEqual({
      serverOrigin,
      tokens,
      activeWorkspaceId: "one",
      deviceId: "test-device-1",
    });
    await controller.signOut();
    await controller.signIn(login);
    const logins = requests.filter(({ path }) => path === routes.login);
    expect(logins.map(({ init }) => JSON.parse(String(init.body)).deviceId)).toEqual([
      "test-device-1",
      "test-device-1",
    ]);
  });

  it("hydrates saved sessions, rotates the tokens and restores a member workspace", async () => {
    const { controller, restart, storage, requests } = setup();
    await controller.hydrate();
    await controller.signIn(login);
    expect((await controller.selectWorkspace("two")).ok).toBe(true);
    expect((await controller.selectWorkspace("unknown")).ok).toBe(false);
    const restored = restart();
    await restored.hydrate();
    const state = restored.getSnapshot();
    expect(state).toMatchObject({ status: "signed_in", activeWorkspace: workspaces[1] });
    expect(await storage.load()).toMatchObject({ tokens: rotated, activeWorkspaceId: "two" });
    if (state.status !== "signed_in") throw new Error("Expected a signed-in state");
    await state.workspaceClient?.listInbox();
    const headers = new Headers(requests.at(-1)?.init.headers);
    expect(headers.get(MOBILE_WORKSPACE_HEADER)).toBe("two");
    expect(headers.get("authorization")).toBe(`Bearer ${rotated.accessToken}`);
  });

  it("clears an invalid saved origin before sending any token", async () => {
    const { controller, storage, requests } = setup();
    await storage.save({
      serverOrigin: "http://factory.example",
      tokens,
      activeWorkspaceId: null,
      deviceId: "test-device",
    });
    await controller.hydrate();
    expect(controller.getSnapshot().status).toBe("signed_out");
    expect(await storage.load()).toBeNull();
    expect(requests).toEqual([]);
  });

  it("clears locally and invokes the sign-out hook when server logout fails", async () => {
    const { controller, storage, offlineLogout, signOutCount } = setup();
    await controller.hydrate();
    await controller.signIn(login);
    offlineLogout();
    expect((await controller.signOut()).ok).toBe(false);
    expect(await storage.load()).toBeNull();
    expect(controller.getSnapshot().status).toBe("signed_out");
    expect(signOutCount()).toBe(1);
  });

  it("removes a remotely revoked session and signs out after self-revocation", async () => {
    const { controller, storage } = setup();
    await controller.hydrate();
    await controller.signIn(login);
    await controller.listSessions();
    expect(controller.getSnapshot()).toMatchObject({
      sessions: [{ deviceSessionId: "current" }, { deviceSessionId: "remote" }],
    });
    expect((await controller.revokeSession("remote")).ok).toBe(true);
    expect(controller.getSnapshot()).toMatchObject({ sessions: [{ deviceSessionId: "current" }] });
    expect((await controller.revokeSession("current")).ok).toBe(true);
    expect(await storage.load()).toBeNull();
    expect(controller.getSnapshot().status).toBe("signed_out");
  });

  it("shows a session expired message when the SDK reports revocation", async () => {
    const { controller, storage, expire } = setup();
    await controller.hydrate();
    await controller.signIn(login);
    expire();
    expect((await controller.listSessions()).ok).toBe(false);
    expect(await storage.load()).toBeNull();
    expect(controller.getSnapshot()).toEqual({
      status: "signed_out",
      message: "Session expired — please sign in again",
    });
  });
});
