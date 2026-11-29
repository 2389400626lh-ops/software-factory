import { expect, it, vi } from "vitest";
import { addPack } from "../src/index.ts";

it("rejects remote HTTP packs before fetching and permits HTTPS and loopback HTTP", async () => {
  const fetcher = vi
    .spyOn(globalThis, "fetch")
    .mockResolvedValue(new Response(null, { status: 404 }));
  try {
    expect(await addPack(".", "http://packs.example.test/pack.json", async () => {})).toEqual({
      ok: false,
      error: "Remote pack URLs must use HTTPS",
    });
    expect(fetcher).not.toHaveBeenCalled();
    for (const host of [
      "https://packs.example.test",
      "http://127.0.0.1",
      "http://[::1]",
      "http://localhost",
    ]) {
      const source = host + "/pack.json";
      expect(await addPack(".", source, async () => {})).toMatchObject({
        ok: false,
        error: "Pack download failed: HTTP 404",
      });
      expect(fetcher).toHaveBeenLastCalledWith(new URL(source), { redirect: "error" });
    }
  } finally {
    fetcher.mockRestore();
  }
});
