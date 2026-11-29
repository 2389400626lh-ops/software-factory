import { TEAM_API_ROUTES } from "@agentrail/contracts";
import { Hono } from "hono";
import { expect, it } from "vitest";
import { reviewPreviewRoutes } from "../src/review-preview-routes.ts";
import type { ServerEnv } from "../src/team.ts";

it("takes a hash and exact object ID only and passes the proved requester to the service", async () => {
  const app = new Hono<ServerEnv>();
  const who = { actor: { kind: "user", id: "reviewer" }, proof: { kind: "owner_socket" } } as const;
  const target = { key: "test", headSha: "b".repeat(40), artifactHash: "sha256:" + "1".repeat(64) };
  reviewPreviewRoutes(
    app,
    {
      start: async (id, caller, b) => {
        expect(caller).toEqual(who);
        return {
          ok: true,
          value: {
            ...b,
            reviewId: "rv",
            stage: { id, attempt: 1 },
            requestedBy: who.actor,
            state: "queued",
            expiresAt: 1,
          },
        };
      },
      stop: async () => ({ ok: true, value: true }),
    },
    () => who,
  );
  const path = TEAM_API_ROUTES.runPreviews.replace(":id", "test");
  const post = (b: unknown) =>
    app.request(path, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(b),
    });
  expect((await post({ ...target, repo: "other/repo" })).status).toBe(400);
  expect((await post({ ...target, headSha: "main" })).status).toBe(400);
  expect((await post(target)).status).toBe(202);
  expect((await app.request(path + "/rv", { method: "DELETE" })).status).toBe(204);
});
