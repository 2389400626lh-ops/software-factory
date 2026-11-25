/**
 * Writes templates/<name>.json from templates/<name>.yaml, so the engine embeds the built-in
 * templates as JSON modules (no YAML parser or file read at run time, and they land in a compiled
 * binary). `--check` fails when a JSON twin is stale; test/template.test.ts runs the same check.
 *
 *   bun packages/workflow/scripts/templates.ts [--check]
 */
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parse } from "yaml";

const dir = new URL("../templates/", import.meta.url).pathname;
const check = process.argv.includes("--check");
let stale = 0;
for (const file of readdirSync(dir).filter((f) => f.endsWith(".yaml"))) {
  const json = `${JSON.stringify(parse(readFileSync(join(dir, file), "utf8")), null, 2)}\n`;
  const target = join(dir, file.replace(/\.yaml$/, ".json"));
  let current = "";
  try {
    current = readFileSync(target, "utf8");
  } catch {}
  if (current === json) continue;
  stale++;
  if (check) console.error(`${target} is stale: run bun packages/workflow/scripts/templates.ts`);
  else writeFileSync(target, json);
}
if (check && stale > 0) process.exit(1);
