import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { logFile } from "../src/log-file.ts";

describe("logFile", () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });

  it("appends timestamped lines, private to the user, and keeps a tail", () => {
    const dir = mkdtempSync(join(tmpdir(), "sf-p1-16-log-"));
    dirs.push(dir);
    const path = join(dir, "logs", "engine.log");
    const log = logFile(path, { keepLines: 2, now: () => new Date(0) });
    log.write("one");
    log.write("two");
    log.write("three");
    expect(readFileSync(path, "utf8")).toBe(
      "1970-01-01T00:00:00.000Z one\n1970-01-01T00:00:00.000Z two\n1970-01-01T00:00:00.000Z three\n",
    );
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(log.tail()).toEqual(["1970-01-01T00:00:00.000Z two", "1970-01-01T00:00:00.000Z three"]);
  });

  it("rotates to .1 past the size cap", () => {
    const dir = mkdtempSync(join(tmpdir(), "sf-p1-16-log-"));
    dirs.push(dir);
    const path = join(dir, "engine.log");
    const log = logFile(path, { maxBytes: 150, now: () => new Date(0) });
    for (let i = 0; i < 6; i++) log.write(`line ${i} ${"x".repeat(20)}`);
    expect(readFileSync(`${path}.1`, "utf8")).toContain("line 0");
    expect(readFileSync(path, "utf8")).not.toContain("line 0");
    expect(readFileSync(path, "utf8")).toContain("line 5");
  });
});
