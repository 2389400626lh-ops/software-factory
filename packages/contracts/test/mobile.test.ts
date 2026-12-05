import { describe, expect, it } from "vitest";
import {
  HOSTED_MOBILE_ROUTES,
  MOBILE_WORKSPACE_HEADER,
  type OpaqueMobilePushPayload,
  parseOpaqueMobilePushPayload,
} from "../src/index.ts";

const payload = {
  v: 1,
  workspaceId: "ws-1",
  runId: "r_test",
  kind: "approval",
} satisfies OpaqueMobilePushPayload;

describe("hosted mobile contract", () => {
  it("publishes the auth, session and push registration routes and workspace selector", () => {
    expect(HOSTED_MOBILE_ROUTES).toEqual({
      login: "/api/hosted/mobile/auth/login",
      refresh: "/api/hosted/mobile/auth/refresh",
      logout: "/api/hosted/mobile/auth/logout",
      sessions: "/api/hosted/mobile/sessions",
      session: "/api/hosted/mobile/sessions/:id",
      pushDevices: "/api/hosted/mobile/push/devices",
      pushDevice: "/api/hosted/mobile/push/devices/:deviceId",
    });
    expect(MOBILE_WORKSPACE_HEADER).toBe("x-factory-workspace");
  });

  it("accepts decoded notifications with and without an approval ID", () => {
    for (const kind of [
      "approval",
      "stale_approval",
      "question",
      "override_request",
      "inconclusive",
      "blocked",
      "returned",
    ] as const) {
      const data = { ...payload, kind };
      expect(parseOpaqueMobilePushPayload(data)).toStrictEqual(data);
    }
    const withApproval = { ...payload, approvalId: "a".repeat(128) };
    expect(parseOpaqueMobilePushPayload(withApproval)).toStrictEqual(withApproval);
  });

  it("requires a flat, closed object of the supported version and kind", () => {
    for (const value of [
      null,
      undefined,
      [],
      false,
      1,
      JSON.stringify(payload),
      {},
      Object.create(payload),
      { ...payload, v: "1" },
      { ...payload, v: 2 },
      { ...payload, kind: "failed" },
      { ...payload, kind: "constructor" },
      { ...payload, filename: "example.txt" },
      { ...payload, approvalId: undefined },
    ])
      expect(parseOpaqueMobilePushPayload(value)).toBeUndefined();
    for (const key of Object.keys(payload)) {
      const partial: Record<string, unknown> = { ...payload };
      delete partial[key];
      expect(parseOpaqueMobilePushPayload(partial)).toBeUndefined();
    }
  });

  it("rejects malformed and oversized identifiers in every ID field", () => {
    for (const key of ["workspaceId", "runId", "approvalId"]) {
      for (const id of ["", " ", "\n", "../r_test", "a".repeat(129), 123, null, {}]) {
        expect(parseOpaqueMobilePushPayload({ ...payload, [key]: id })).toBeUndefined();
      }
    }
  });
});
