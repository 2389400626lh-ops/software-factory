import { expect, it } from "vitest";
import { restrictedBlobResponse } from "../src/restricted-access.ts";

it("returns public tombstone metadata only for a visible expired reference and 503 for unavailable live bytes", async () => {
  const hash = `sha256:${"b".repeat(64)}` as const;
  const tombstone = { sha256: hash, reason: "manual", tombstonedAt: new Date(0).toISOString() };
  const res = await restrictedBlobResponse(
    hash,
    "GET",
    async () => ({ state: "tombstoned", tombstone }),
    async () => {
      throw new Error("unexpected fetch");
    },
  );
  expect(res.status).toBe(410);
  expect(await res.json()).toEqual({
    ok: false,
    error: { code: "artifact_tombstoned", tombstone },
  });
  expect(
    (
      await restrictedBlobResponse(
        hash,
        "HEAD",
        async () => ({ state: "live" }),
        async () => null,
      )
    ).status,
  ).toBe(503);
});
