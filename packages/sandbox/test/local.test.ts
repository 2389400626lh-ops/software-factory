import { createLocalProvider } from "@agentrail/sandbox/local";
import { sandboxConformance } from "@agentrail/sandbox/testkit";
import { describe, expect, it } from "vitest";

sandboxConformance({ describe, it }, "local", createLocalProvider);

it("reads at most the requested prefix and refuses oversized listings", async () => {
  const box = await createLocalProvider().create({ ttlMs: 30_000 });
  try {
    const bytes = Uint8Array.from([1, 2, 3, 4]);
    await box.files.write("sample", bytes);
    for (const cap of [0, 1, 3, 4, 5]) {
      expect([...(await box.files.read("sample", cap))]).toEqual([...bytes.slice(0, cap)]);
    }
    await expect(box.files.list(".", 3)).rejects.toMatchObject({ code: "limit" });
    expect(await box.files.list(".", 100)).toEqual(["sample"]);
  } finally {
    await box.destroy();
  }
});
