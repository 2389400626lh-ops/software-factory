import { TEAM_API_ROUTES } from "@agentrail/contracts";
import { Hono } from "hono";
import { expect, it } from "vitest";
import { controlRoutes } from "../src/control-routes.ts";
import type { ServerEnv } from "../src/team.ts";

it("rejects caller-supplied authority, extra keys and commands exceeding the UTF-8 byte cap", async () => {
  const app = new Hono<ServerEnv>();
  let calls = 0;
  const refused = async () => {
    calls++;
    return {
      ok: false as const,
      error: { code: "stale_fence" as const, message: "The lease ended." },
    };
  };
  controlRoutes(
    app,
    { take: refused, heartbeat: refused, command: refused, release: refused, output: refused },
    () => ({ actor: { kind: "user", id: "test" }, proof: { kind: "owner_socket" } }),
  );
  const url = TEAM_API_ROUTES.runSession.replace(":id", "test") + "/control";
  const post = (suffix: string, data: unknown) =>
    app.request(url + suffix, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(data),
    });
  expect((await post("", { key: "k", leaseId: "l", holder: "other" })).status).toBe(400);
  expect(
    (
      await post("/commands", {
        controlId: "c",
        leaseId: "l",
        key: "k",
        command: "😀".repeat(1025),
      })
    ).status,
  ).toBe(400);
  expect(calls).toBe(0);
  expect((await post("", { key: "k", leaseId: "l" })).status).toBe(409);
});
