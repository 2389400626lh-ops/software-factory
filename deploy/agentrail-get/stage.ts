/** Stage only release installers and published schema files from one committed revision. */
import { execFileSync } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

const root = resolve(import.meta.dirname, "../..");
const dist = join(import.meta.dirname, "dist");
const git = (...args: string[]) => execFileSync("git", args, { cwd: root });
const sha = git("rev-parse", "--verify", "HEAD").toString().trim();

rmSync(dist, { force: true, recursive: true });
mkdirSync(dist);
for (const script of ["install.sh", "install.ps1"]) {
  writeFileSync(join(dist, script), git("show", `${sha}:install/${script}`));
}
for (const [source, destination] of [
  ["schemas/v1beta1", "factory/v1beta1"],
  ["packs/perf/skills/perf/schemas", "packs/perf/v1"],
  ["packs/design/skills/design/schemas", "packs/design"],
] as const) {
  const names = git("ls-tree", "--name-only", "-z", `${sha}:${source}`)
    .toString()
    .split("\0")
    .filter((name) => /^[\w.-]+\.json$/.test(name));
  if (!names.length) throw new Error(`No schemas found in ${source}`);
  mkdirSync(join(dist, destination), { recursive: true });
  for (const name of names) {
    const data = git("show", `${sha}:${source}/${name}`);
    const schema = JSON.parse(data.toString());
    if (!schema.$schema) throw new Error(`Expected a JSON schema in ${source}/${name}`);
    writeFileSync(join(dist, destination, name), data);
  }
  console.log(`Staged ${names.length} schemas under /${destination}`);
}
console.log(`Staged installers and schemas at ${sha} in ${dist}`);
