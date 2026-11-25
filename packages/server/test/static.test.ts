import { mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { resolveInside } from "../src/index.ts";
import { readInside } from "../src/static.ts";
import { demoApp } from "./helpers.ts";

let dir: string;
let outside: string;

beforeEach(() => {
  outside = mkdtempSync(join(tmpdir(), "sf-p1-05-static-"));
  dir = join(outside, "dist");
  mkdirSync(join(dir, "assets"), { recursive: true });
  writeFileSync(join(dir, "index.html"), "<!doctype html><title>app</title>");
  writeFileSync(join(dir, "assets", "index-CT0GVow_.js"), "console.log(1)");
  writeFileSync(join(dir, "assets", "index-zzEQM94X.css"), "body{}");
  writeFileSync(join(dir, "favicon.svg"), "<svg/>");
  writeFileSync(join(outside, "secret.txt"), "test-token-not-a-secret");
});
afterEach(() => rmSync(outside, { recursive: true, force: true }));

describe("static web app", () => {
  it("serves index.html, hashed assets and other files with the right types and caching", async () => {
    const { request } = demoApp({ webDir: dir });
    const index = await request("/");
    expect(index.status).toBe(200);
    expect(index.headers.get("content-type")).toBe("text/html; charset=utf-8");
    expect(index.headers.get("cache-control")).toBe("no-cache");
    expect(await index.text()).toContain("<title>app</title>");

    const js = await request("/assets/index-CT0GVow_.js");
    expect(js.status).toBe(200);
    expect(js.headers.get("content-type")).toBe("text/javascript; charset=utf-8");
    expect(js.headers.get("cache-control")).toBe("public, max-age=31536000, immutable");

    const css = await request("/assets/index-zzEQM94X.css");
    expect(css.headers.get("content-type")).toBe("text/css; charset=utf-8");

    const svg = await request("/favicon.svg");
    expect(svg.headers.get("content-type")).toBe("image/svg+xml");
    expect(svg.headers.get("cache-control")).toBe("no-cache");
    expect(svg.headers.get("x-content-type-options")).toBe("nosniff");

    const head = await request("/assets/index-CT0GVow_.js", { method: "HEAD" });
    expect(head.status).toBe(200);
    expect(head.headers.get("content-length")).toBe(String("console.log(1)".length));
    expect(await head.text()).toBe("");
  });

  it("falls back to index.html for client routes, not for missing files", async () => {
    const { request } = demoApp({ webDir: dir });
    for (const path of ["/runs", "/runs/r_demo913", "/inbox/", "/settings/profile"]) {
      const res = await request(path);
      expect(res.status, path).toBe(200);
      expect(await res.text()).toContain("<title>app</title>");
    }
    for (const path of ["/missing.js", "/assets/index-missing1.js", "/assets/chunk"]) {
      const res = await request(path);
      expect(res.status, path).toBe(404);
      expect(res.headers.get("content-type")).toMatch(/^text\/plain/);
    }
  });

  it("keeps API 404s JSON", async () => {
    const { request } = demoApp({ webDir: dir });
    const res = await request("/api/v0/runs/r_demo913/nope");
    expect(res.status).toBe(404);
    expect(res.headers.get("content-type")).toMatch(/^application\/json/);
  });

  it("never serves files outside the directory", async () => {
    const { request } = demoApp({ webDir: dir });
    for (const path of [
      "/../secret.txt",
      "/%2e%2e/secret.txt",
      "/assets/%2e%2e/%2e%2e/secret.txt",
      "/..%2fsecret.txt",
      "/%5c..%5csecret.txt",
      "/index.html%00.js",
      "/%252e%252e/secret.txt",
      "/assets/..%252f..%252fsecret.txt",
    ]) {
      const res = await request(path);
      expect(await res.text(), path).not.toContain("test-token-not-a-secret");
    }
    expect(resolveInside(dir, "/../secret.txt")).toBeUndefined();
    expect(resolveInside(dir, "/%2e%2e/secret.txt")).toBeUndefined();
    expect(resolveInside(dir, "/assets/x.js")).toBe(join(dir, "assets", "x.js"));
  });

  it("refuses symbolic links that lead outside the directory, for files, folders and the fallback", async () => {
    const leak = join(outside, "leak");
    mkdirSync(leak);
    writeFileSync(join(leak, "app-AAAAAAAA.js"), "test-token-not-a-secret");
    symlinkSync(leak, join(dir, "linked"), "dir");
    symlinkSync(join(outside, "secret.txt"), join(dir, "secret.txt"));
    symlinkSync(leak, join(dir, "assets", "nested"), "dir");
    const { request } = demoApp({ webDir: dir });
    for (const path of [
      "/linked/app-AAAAAAAA.js",
      "/secret.txt",
      "/assets/nested/app-AAAAAAAA.js",
    ]) {
      const res = await request(path);
      expect(res.status, path).toBe(404);
      expect(await res.text(), path).not.toContain("test-token-not-a-secret");
    }
    expect(resolveInside(dir, "/linked")).toBeUndefined();
    expect(resolveInside(dir, "/linked/missing.js")).toBeUndefined();
    expect(resolveInside(dir, "/secret.txt")).toBeUndefined();

    // The SPA fallback reads index.html through the same check.
    rmSync(join(dir, "index.html"));
    writeFileSync(join(leak, "index.html"), "<title>test-token-not-a-secret</title>");
    symlinkSync(join(leak, "index.html"), join(dir, "index.html"));
    for (const path of ["/", "/runs"]) {
      const res = await request(path);
      expect(res.status, path).toBe(404);
      expect(await res.text(), path).not.toContain("test-token-not-a-secret");
    }
  });

  it("follows symbolic links that stay inside the directory, and a linked root", async () => {
    symlinkSync(join(dir, "favicon.svg"), join(dir, "icon.svg"));
    const linkedRoot = join(outside, "current");
    symlinkSync(dir, linkedRoot, "dir");
    for (const webDir of [dir, linkedRoot]) {
      const { request } = demoApp({ webDir });
      const res = await request("/icon.svg");
      expect(res.status, webDir).toBe(200);
      expect(await res.text()).toBe("<svg/>");
      expect((await request("/runs")).status, webDir).toBe(200);
    }
    expect(resolveInside(dir, "/icon.svg")).toBe(join(dir, "icon.svg"));
    expect(resolveInside(linkedRoot, "/assets/missing.js")).toBe(
      join(linkedRoot, "assets", "missing.js"),
    );
  });

  it("refuses a file swapped between opening it and checking where it is", async () => {
    // The name is a link to the outside file when opened; then a regular file inside the root
    // takes its place, so the name's real path looks contained while the open handle is not.
    symlinkSync(join(outside, "secret.txt"), join(dir, "swap.txt"));
    const swapped = await readInside(dir, join(dir, "swap.txt"), async () => {
      writeFileSync(join(dir, "swap.tmp"), "inside");
      renameSync(join(dir, "swap.tmp"), join(dir, "swap.txt"));
    });
    expect(swapped).toBeUndefined();
    const plain = await readInside(dir, join(dir, "favicon.svg"));
    expect(new TextDecoder().decode(plain)).toBe("<svg/>");
  });

  it("explains when the web app is not built", async () => {
    for (const webDir of [undefined, join(outside, "empty")]) {
      const { request } = demoApp({ webDir });
      const res = await request("/");
      expect(res.status).toBe(404);
      expect(res.headers.get("content-type")).toMatch(/^text\/html/);
      expect(await res.text()).toContain("bun run web:build");
      expect((await request("/api/v0/health")).status).toBe(200);
    }
  });

  it("rejects writes to static paths", async () => {
    const { request } = demoApp({ webDir: dir });
    const res = await request("/index.html", {
      method: "POST",
      headers: { origin: "http://127.0.0.1:7347" },
    });
    expect(res.status).toBe(405);
  });
});
