import { readFile } from "node:fs/promises";
import { expect, it } from "vitest";
import { PORTS } from "../../src/config.ts";

// REVIEW P0-14b: GW-01
it.skip("omits the negative-control listener from the default agent gateway configuration", async () => {
  const config = await readFile(new URL("../../gateway/config.yaml", import.meta.url), "utf8");
  expect(config.includes(`- port: ${PORTS.misconfigured}`)).toBe(false);
});

// REVIEW P0-14b: GW-10
it.skip("keeps raw container output out of the verification failure handler", async () => {
  const script = await readFile(new URL("../../run.sh", import.meta.url), "utf8");
  const handler = script.slice(script.indexOf("finish() {"), script.indexOf("trap finish EXIT"));
  expect(handler).not.toMatch(/^\s*docker compose logs[^\n|]*\|\| true$/m);
});
