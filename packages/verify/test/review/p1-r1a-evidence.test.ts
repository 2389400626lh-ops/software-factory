import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { directoryEvidenceSink } from "../../src/index.ts";

it.skip("EVD-01: an interrupted write cannot be acknowledged as complete content-addressed evidence", async () => {
  const dir = await mkdtemp(join(tmpdir(), "sf-p1-r1a-evidence-"));
  try {
    const content = "unit test output\n";
    const hex = createHash("sha256").update(content).digest("hex");
    const path = join(dir, `sha256-${hex}`);
    await writeFile(path, "");
    let linked: string;
    try {
      const saved = await directoryEvidenceSink(dir).put({
        content,
        kind: "log",
        label: "unit tests",
        mediaType: "text/plain",
      });
      linked = saved.hash;
    } catch (error) {
      // Explicitly reporting existing corrupt data is also acceptable.
      if (!(error instanceof Error) || !/corrupt|hash|digest|incomplete/i.test(error.message))
        throw error;
      return;
    }
    expect(linked).toBe(`sha256:${hex}`);
    expect(await readFile(path, "utf8")).toBe(content);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
