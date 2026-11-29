import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { stripVTControlCharacters } from "node:util";

const root = fileURLToPath(new URL("../../", import.meta.url));
const env = { ...process.env, DOCKER_HOST: "unix:///tmp/sf-no-docker.sock" };

function read(file: string): string {
  return readFileSync(new URL(file, import.meta.url), "utf8");
}

function vitestFiles(shard?: string): string[] {
  const args = ["list", "--filesOnly", "--json"];
  if (shard) args.push(`--shard=${shard}`);
  const run = spawnSync("node", ["node_modules/vitest/vitest.mjs", ...args], {
    cwd: root,
    env,
    encoding: "utf8",
  });
  if (run.status !== 0) throw new Error(`Vitest discovery failed: ${run.stderr}`);
  const tests: { file: string }[] = JSON.parse(run.stdout);
  return tests.map(({ file }) => relative(root, file));
}

function bunFiles(shard?: string): string[] {
  // The JUnit reporter includes files that produce no console output, even
  // when the name filter prevents every test body from running.
  const directory = mkdtempSync(join(tmpdir(), "sf-bun-discovery-"));
  try {
    const report = join(directory, "files.xml");
    const args = [
      "run",
      "test:bun",
      "--test-name-pattern=(?!)",
      "--reporter=junit",
      `--reporter-outfile=${report}`,
    ];
    if (shard) args.push(`--shard=${shard}`);
    const run = spawnSync("bun", args, { cwd: root, env, encoding: "utf8" });
    const output = stripVTControlCharacters(`${run.stdout}\n${run.stderr}`);
    const noMatches = /^error: regex "\(\?!\)" matched 0 tests\. Searched ([\d,]+) files?\b/m;
    const ran = /^Ran .* across ([\d,]+) files?\b/m;
    const summary = run.status === 0 ? ran : noMatches;
    const count = Number(summary.exec(output)?.[1]?.replaceAll(",", ""));
    const failure = () => new Error(`Bun discovery failed (${shard ?? "unsharded"}): ${output}`);
    if ((run.status !== 0 && run.status !== 1) || !count) throw failure();

    // File-level suites use the path for both name and file. Nested suites
    // also carry a source line and may have arbitrary describe names.
    const fileSuite = /<testsuite name="((?:packages|apps|spikes)\/[^"]+)" file="\1"(?! line=)/g;
    const entities: Record<string, string> = { amp: "&", apos: "'", gt: ">", lt: "<", quot: '"' };
    const files = Array.from(readFileSync(report, "utf8").matchAll(fileSuite), ([, file = ""]) =>
      file.replace(
        /&(amp|apos|gt|lt|quot);/g,
        (match, entity: string) => entities[entity] ?? match,
      ),
    );
    if (files.length !== count) throw failure();
    return files;
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

function checkShards(
  name: string,
  shards: string[],
  discover: (shard?: string) => string[],
): Set<string> {
  const expected = new Set(discover());
  const assigned = new Map<string, number>();
  for (const shard of shards) {
    for (const file of discover(shard)) {
      assigned.set(file, (assigned.get(file) ?? 0) + 1);
    }
  }
  const problems: string[] = [];
  for (const file of expected) {
    const count = assigned.get(file) ?? 0;
    if (count !== 1) problems.push(`${file}: in ${count} shards, expected 1`);
  }
  for (const file of assigned.keys()) {
    if (!expected.has(file)) problems.push(`${file}: only discovered in a shard`);
  }
  if (problems.length > 0) throw new Error(`${name} shard coverage:\n${problems.join("\n")}`);
  console.log(`${name}: ${expected.size} files across ${shards.length} shards, each assigned once`);
  return expected;
}

function checkSandbox(vitest: Set<string>, bun: Set<string>): void {
  const files = read("sandbox-test-files.txt").split("\n").filter(Boolean);
  const sandbox = new Set(files);
  if (sandbox.size !== files.length) throw new Error("Duplicate entry in sandbox-test-files.txt");

  // The cross-uid checks require Linux and run after check.sh has built the image.
  const preview = "packages/sandbox/test/preview.test.ts";
  const wrapper = read("sandbox-suite.sh")
    .split("\n")
    .map((line) => line.trim());
  if (!wrapper.includes(`bun run test ${preview}`) || !wrapper.includes(`bun test ${preview}`)) {
    throw new Error(`Sandbox suite must run ${preview} on both runners`);
  }
  sandbox.add(preview);

  for (const file of sandbox) {
    if (!vitest.has(file) || !bun.has(file)) {
      throw new Error(`Sandbox test not discoverable by both runners: ${file}`);
    }
  }

  const fixture =
    /\b(?:SANDBOX_REFERENCE_TESTS|SANDBOX_SSH_\w+|SF_P2_41_(?:SSH_PREVIEW|PREVIEW_IMAGE))\b|up-ssh-fixture\.ts/;
  const provider = /\bcreate(?:Docker|Ssh)Provider\s*\(/;
  const command = /\b(?:exec(?:File)?|spawn)(?:Sync)?\(\s*["'](?:docker|ssh)["']/;
  for (const file of new Set([...vitest, ...bun])) {
    if (sandbox.has(file)) continue;
    const source = readFileSync(join(root, file), "utf8");
    // These Docker test bodies are gated by the independently scheduled red-team job.
    const redteam =
      file.startsWith("packages/redteam/test/") && source.includes("process.env.REDTEAM_SUITE");
    if (fixture.test(source) || (!redteam && (provider.test(source) || command.test(source)))) {
      throw new Error(`Docker/SSH test missing from sandbox-test-files.txt: ${file}`);
    }
  }
  console.log(`Sandbox: ${sandbox.size} Docker/SSH files covered on both runners`);
}

const matrix: { node: string[]; bun: string[] } = JSON.parse(read("test-shards.json"));
checkSandbox(
  checkShards("Vitest", matrix.node, vitestFiles),
  checkShards("Bun", matrix.bun, bunFiles),
);
