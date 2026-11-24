/**
 * Builds the binary, then runs it on fixtures and compares the output to the golden files.
 * Run with `bun run smoke` from packages/cli. Exits non-zero on any mismatch.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";

const root = join(import.meta.dirname, "..");
const exe = join(root, "dist", process.platform === "win32" ? "factory.exe" : "factory");
const fixtures = join(root, "test", "fixtures");

const build = Bun.spawnSync(["bun", "run", join(root, "scripts", "build.ts")], {
  stdout: "inherit",
  stderr: "inherit",
});
if (build.exitCode !== 0) process.exit(build.exitCode ?? 1);

let failures = 0;
function expect(label: string, ok: boolean, detail = "") {
  console.log(`${ok ? "ok  " : "FAIL"} ${label}${ok ? "" : `\n${detail}`}`);
  if (!ok) failures++;
}

function runBinary(args: string[], cwd: string) {
  const p = Bun.spawnSync([exe, ...args], { cwd, stdout: "pipe", stderr: "pipe" });
  return { code: p.exitCode, out: p.stdout.toString(), err: p.stderr.toString() };
}

for (const [fixture, code] of [
  ["valid-minimal", 0],
  ["valid-extends", 0],
  ["broken-references", 1],
  ["broken-yaml", 1],
] as const) {
  const json = runBinary(["validate", fixture, "--json"], fixtures);
  expect(
    `${fixture} --json: exit ${code}, matches expected.json`,
    json.code === code &&
      json.out === readFileSync(join(fixtures, fixture, "expected.json"), "utf8"),
    `exit ${json.code}\n${json.out}${json.err}`,
  );
  const human = runBinary(["validate", fixture], fixtures);
  expect(
    `${fixture}: exit ${code}, matches expected.txt`,
    human.code === code &&
      human.out === readFileSync(join(fixtures, fixture, "expected.txt"), "utf8"),
    `exit ${human.code}\n${human.out}${human.err}`,
  );
}

// With no argument it finds .factory above the current directory.
const nested = runBinary(["validate"], join(fixtures, "valid-minimal", ".factory", "gates"));
expect("no argument: finds .factory upward", nested.code === 0, nested.out + nested.err);

expect("--version prints a version", runBinary(["--version"], root).out.trim().length > 0);
expect("bad option exits 2", runBinary(["validate", "--nope"], root).code === 2);

if (failures > 0) {
  console.error(`${failures} smoke check(s) failed`);
  process.exit(1);
}
console.log("smoke: all checks passed");
