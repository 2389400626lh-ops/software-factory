/**
 * Builds the binary, then runs it:
 * - on the golden fixtures, comparing the output to the golden files;
 * - on examples/, which must validate with no problems at all;
 * - on every invalid fixture in schemas/v1beta1/fixtures/invalid, which must be rejected with
 *   the keyword and position its `.expect.json` names (exit criterion 3, end-to-end step 4).
 * Run with `bun run smoke` from packages/cli. Exits non-zero on any mismatch.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { argsFor, INVALID_DIR, listInvalidFixtures, verify } from "../test/invalid-fixtures.ts";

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
  ["broken-cel-scopes", 1],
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

// Every example validates, with no errors and no warnings.
const examples = join(root, "..", "..", "examples");
const ex = runBinary(["validate", examples, "--json"], examples);
let exProblems: unknown[] = ["unparsed"];
try {
  exProblems = (JSON.parse(ex.out) as { problems: unknown[] }).problems;
} catch {}
expect(
  "examples: exit 0, no problems",
  ex.code === 0 && exProblems.length === 0,
  `exit ${ex.code}\n${ex.out}${ex.err}`,
);

// Every invalid fixture is rejected with the expected keyword at the expected position.
const invalid = listInvalidFixtures();
let rejected = 0;
for (const f of invalid) {
  const human = runBinary(argsFor(f, false), INVALID_DIR);
  const json = runBinary(argsFor(f, true), INVALID_DIR);
  const failures = verify(
    f,
    { code: human.code, stdout: human.out },
    { code: json.code, stdout: json.out },
  );
  if (failures.length === 0) rejected++;
  else expect(`invalid fixture ${f.name}`, false, failures.join("\n"));
}
expect(
  `invalid fixtures: ${rejected} of ${invalid.length} rejected as expected`,
  invalid.length >= 59 && rejected === invalid.length,
);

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
