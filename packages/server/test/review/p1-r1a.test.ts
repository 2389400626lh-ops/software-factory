import { mkdir, mkdtemp, realpath, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative, sep } from "node:path";
import { expect, it } from "vitest";
import { resolveInside } from "../../src/static.ts";

it.skip("SRV-01: a static path accepted by the resolver stays within the physical web root", async () => {
  const fixture = await mkdtemp(join(tmpdir(), "sf-p1-r1a-path-"));
  try {
    const root = join(fixture, "site");
    const assets = join(fixture, "assets");
    await mkdir(root);
    await mkdir(assets);
    await symlink(assets, join(root, "assets"), "dir");
    // Only inspect the resolved directory. There is no file or HTTP request in this fixture.
    const candidate = resolveInside(root, "/assets");
    const path =
      candidate === undefined
        ? undefined
        : relative(await realpath(root), await realpath(candidate));
    expect(path === undefined || !path.split(sep).includes("..")).toBe(true);
  } finally {
    await rm(fixture, { recursive: true, force: true });
  }
});
