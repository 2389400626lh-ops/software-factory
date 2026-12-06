import { execFile } from "node:child_process";
import { lstat, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { type Capability, matrix, type Suite } from "./matrix.ts";

const exec = promisify(execFile);
export const root = fileURLToPath(new URL("../../../", import.meta.url));
export const runtime = process.versions.bun ? "bun" : "node";
export const runtimeVersion = process.versions.bun ?? process.versions.node;

async function runSuite(suite: Suite, dir: string) {
  const junit = join(dir, "results.xml");
  await rm(junit, { force: true });
  const args =
    runtime === "bun"
      ? ["test", "--reporter=junit", "--reporter-outfile=" + junit]
      : [
          join(root, "node_modules/vitest/vitest.mjs"),
          "run",
          "--no-file-parallelism",
          "--reporter=junit",
          "--outputFile=" + junit,
        ];
  if (suite.title) args.push("-t", suite.title.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  // Provisioning credentials, live URLs and outer test-runner options never enter fixtures.
  await exec(process.execPath, [...args, ...suite.files], {
    cwd: root,
    env: {
      PATH: process.env.PATH,
      HOME: dir,
      TMPDIR: dir,
      TEMP: dir,
      TMP: dir,
      SystemRoot: process.env.SystemRoot,
    },
    timeout: 90000,
    maxBuffer: 8 * 1024 * 1024,
  });
  const xml = await readFile(junit, "utf8");
  // Both pinned runners produce one JUnit testsuite per file. An empty selection,
  // filtered-out file, or conditional skip (including a missing Node worker) fails closed.
  const suites = [...xml.matchAll(/<testsuite\s+([^>]+)>/g)].map((m) => m[1]!);
  let passed = 0;
  for (const file of suite.files) {
    const tag = suites.find((t) => t.includes('name="' + file + '"'));
    if (!tag) throw Error("missing suite");
    const count = Number(tag.match(/\btests="(\d+)"/)?.[1]),
      skips = Number(tag.match(/\bskipped="(\d+)"/)?.[1]);
    if (!(count > skips) || (suite.title ? count - skips !== 1 : skips !== 0))
      throw Error("incomplete suite");
    passed += count - skips;
  }
  return passed;
}

export async function runFixtures(capability: Capability) {
  const observations: string[] = [];
  let interrupted = false;
  let ok = true,
    clean = false,
    dir: string | undefined;
  const versions: Record<string, string> = { [runtime]: runtimeVersion };
  try {
    dir = await mkdtemp(join(process.platform === "win32" ? tmpdir() : "/tmp", "sf13-"));
    for (const suite of matrix[capability].suites) {
      const label = suite.title ?? suite.files.join(", ");
      try {
        for (const file of suite.files) {
          const pkg = file.split("/").slice(0, 2).join("/");
          const { name, version } = JSON.parse(
            await readFile(join(root, pkg, "package.json"), "utf8"),
          );
          versions[name] = version;
        }
        const passed = await runSuite(suite, dir);
        observations.push(label + " (" + passed + " passed)");
      } catch (error) {
        ok = false;
        const failure = error as { killed?: boolean; signal?: string; code?: number };
        if (failure.killed || failure.signal) interrupted = true;
        const reason = typeof failure.code === "number" ? " (exit " + failure.code + ")" : "";
        observations.push("Fixture failed: " + label + reason);
      }
    }
  } catch {
    ok = false;
    observations.push("Fixture setup failed");
  } finally {
    if (dir) {
      try {
        await rm(dir, { recursive: true, force: true });
        await lstat(dir);
      } catch (error) {
        clean = (error as NodeJS.ErrnoException).code === "ENOENT";
      }
    }
  }
  return { ok, clean: clean && !interrupted, versions, observations };
}
