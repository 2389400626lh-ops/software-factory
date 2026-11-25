import { expect, it } from "vitest";
import { capture } from "../src/transport.ts";

it("times out a transport process that never closes its output", async () => {
  await expect(
    capture(
      { command: process.execPath, args: ["-e", "setInterval(() => {}, 1000)"] },
      undefined,
      Infinity,
      50,
    ),
  ).rejects.toThrow("timed out");
}, 2000);
