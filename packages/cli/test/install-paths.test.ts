import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { installPrefix, isEmbeddedModuleUrl } from "../src/install-paths.ts";

let dir: string;
beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "sf-install-paths-")));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function release(name = "factory") {
  const prefix = join(dir, "factory-1.0.0-test");
  mkdirSync(join(prefix, "bin"), { recursive: true });
  const binary = join(prefix, "bin", name);
  writeFileSync(binary, "");
  return { prefix, binary };
}

describe("installPrefix", () => {
  it("is undefined for a source run", () => {
    expect(installPrefix(null)).toBeUndefined();
    expect(installPrefix("")).toBeUndefined();
  });

  it("returns the directory above bin/ for an installed binary", () => {
    const { prefix, binary } = release();
    expect(installPrefix(binary)).toBe(prefix);
  });

  it("follows a symlink on PATH to the real binary", () => {
    // Windows symlinks need Developer Mode or elevation; shims are covered below.
    if (process.platform === "win32") return;
    const { prefix, binary } = release();
    mkdirSync(join(dir, "path"));
    symlinkSync(binary, join(dir, "path", "factory"));
    expect(installPrefix(join(dir, "path", "factory"))).toBe(prefix);
  });

  it("falls back to the path as given when realpath fails", () => {
    const missing = join(dir, "gone", "bin", "factory");
    expect(installPrefix(missing)).toBe(join(dir, "gone"));
    const realpath = vi.fn(() => {
      throw Object.assign(new Error("EPERM"), { code: "EPERM" });
    });
    expect(installPrefix("/opt/factory/bin/factory", { platform: "linux", realpath })).toBe(
      "/opt/factory",
    );
    expect(realpath).toHaveBeenCalledWith("/opt/factory/bin/factory");
  });

  it("resolves Windows paths with Windows separators", () => {
    const realpath = vi.fn((path: string) => path);
    expect(
      installPrefix("C:\\Program Files\\Factory\\bin\\factory.exe", {
        platform: "win32",
        realpath,
      }),
    ).toBe("C:\\Program Files\\Factory");
    // A shim (npm, winget) resolves to the real install before the prefix is taken.
    const shim = vi.fn(() => "D:\\tools\\factory-1.0.0-windows-arm64\\bin\\factory.exe");
    expect(
      installPrefix("C:\\Users\\dev\\AppData\\Local\\bin\\factory.exe", {
        platform: "win32",
        realpath: shim,
      }),
    ).toBe("D:\\tools\\factory-1.0.0-windows-arm64");
    const unresolved = vi.fn(() => {
      throw new Error("EISDIR: illegal operation on a directory, realpath");
    });
    expect(
      installPrefix("\\\\server\\share\\factory\\bin\\factory.exe", {
        platform: "win32",
        realpath: unresolved,
      }),
    ).toBe("\\\\server\\share\\factory");
  });
});

describe("isEmbeddedModuleUrl", () => {
  it("recognises Bun's embedded filesystem on every platform", () => {
    expect(isEmbeddedModuleUrl("file:///$bunfs/root/factory")).toBe(true);
    expect(isEmbeddedModuleUrl("file:///B:/~BUN/root/factory.exe")).toBe(true);
    expect(isEmbeddedModuleUrl("file:///B:/%7EBUN/root/factory.exe")).toBe(true);
    expect(isEmbeddedModuleUrl("file:///Users/dev/sf/packages/cli/src/install-paths.ts")).toBe(
      false,
    );
    expect(isEmbeddedModuleUrl("file:///C:/sf/packages/cli/src/install-paths.ts")).toBe(false);
    expect(isEmbeddedModuleUrl("file:///B:/sf/packages/cli/src/install-paths.ts")).toBe(false);
  });
});
