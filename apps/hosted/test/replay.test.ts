import { fileURLToPath } from "node:url";
import { CSP } from "@agentrail/server";
import { expect, it } from "vitest";
import { createHostedApp } from "../src/index.ts";
import { fixture } from "./fixture.ts";

const webDir = fileURLToPath(new URL("../../web/", import.meta.url));
const token = "phc_test-token-replay";

it("keeps replay off by default and limits configured connections to hosted HTML", async () => {
  for (const enabled of [false, true]) {
    const f = await fixture({
      webDir,
      ...(enabled && { posthogProjectToken: token, posthogRegion: "eu" }),
    });
    try {
      const c = f.client();
      const session = () => c.json<{ replay?: unknown }>("GET", "/api/hosted/session");
      expect((await session()).replay).toBeUndefined();
      await c.register();
      expect((await session()).replay).toEqual(
        enabled ? { token, host: "https://eu.i.posthog.com" } : undefined,
      );
      const html = await c.request("GET", "/");
      expect(html.headers.get("content-security-policy")).toBe(
        enabled
          ? CSP.replace(
              "connect-src 'self'",
              "connect-src 'self' https://eu.i.posthog.com https://eu-assets.i.posthog.com",
            )
          : CSP,
      );
      expect(
        (await c.request("GET", "/api/hosted/session")).headers.get("content-security-policy"),
      ).toBe(CSP);
    } finally {
      await f.close();
    }
  }
});

it("rejects non-project credentials and unrecognized regions before serving traffic", async () => {
  await expect(createHostedApp({ posthogProjectToken: "test-token-personal" })).rejects.toThrow(
    "public PostHog",
  );
  await expect(
    createHostedApp({ posthogProjectToken: token, posthogRegion: "outside" }),
  ).rejects.toThrow("region");
});
