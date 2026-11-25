import { createHash } from "node:crypto";
import { mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { directoryEvidenceSink } from "../src/index.ts";

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "sf-p1-f1-evidence-"));
});
afterEach(() => rm(dir, { recursive: true, force: true }));

const put = (content: string) =>
  directoryEvidenceSink(dir).put({ content, kind: "log", label: "tests", mediaType: "text/plain" });
const hexOf = (text: string) => createHash("sha256").update(text).digest("hex");

describe("directoryEvidenceSink (EVD-01)", () => {
  it("writes the bytes once under their hash, private, with no partial file left behind", async () => {
    const link = await put("412 passed\n");
    const path = join(dir, `sha256-${hexOf("412 passed\n")}`);
    expect(link.hash).toBe(`sha256:${hexOf("412 passed\n")}`);
    expect(await readFile(path, "utf8")).toBe("412 passed\n");
    if (process.platform !== "win32") expect((await stat(path)).mode & 0o777).toBe(0o600);
    await put("412 passed\n");
    expect(await readdir(dir)).toEqual([`sha256-${hexOf("412 passed\n")}`]);
  });

  it("replaces a file under the final name whose bytes don't match it", async () => {
    const path = join(dir, `sha256-${hexOf("full output\n")}`);
    await writeFile(path, "full out");
    await put("full output\n");
    expect(await readFile(path, "utf8")).toBe("full output\n");
  });

  it("lets concurrent writers of the same content both succeed", async () => {
    const sink = directoryEvidenceSink(dir);
    const input = { content: "same\n", kind: "log", label: "x", mediaType: "text/plain" } as const;
    const links = await Promise.all([sink.put(input), sink.put(input), sink.put(input)]);
    expect(new Set(links.map((l) => l.hash)).size).toBe(1);
    expect(await readdir(dir)).toEqual([`sha256-${hexOf("same\n")}`]);
  });
});
