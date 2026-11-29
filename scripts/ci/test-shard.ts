import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

export const root = fileURLToPath(new URL("../../", import.meta.url));
export const sandboxFiles = readFileSync(new URL("sandbox-test-files.txt", import.meta.url), "utf8")
  .split("\n")
  .filter(Boolean);

export function shardArgs(runner: "node" | "bun", shard: string): string[] {
  const args = [`--shard=${shard}`];
  if (runner === "node") {
    return args.concat(sandboxFiles.map((file) => `--exclude=${file}`));
  }
  // Bun uses only the last ignore flag. A brace glob applies all the paths.
  if (sandboxFiles.length === 0) return args;
  const glob = sandboxFiles.length === 1 ? sandboxFiles[0] : `{${sandboxFiles.join(",")}}`;
  return args.concat(`--path-ignore-patterns=${glob}`);
}

if (import.meta.main) {
  const [, , runner, shard] = process.argv;
  if ((runner !== "node" && runner !== "bun") || !shard) {
    throw new Error("Usage: node scripts/ci/test-shard.ts <node|bun> <index/count>");
  }
  const script = runner === "node" ? "test" : "test:bun";
  const result = spawnSync("bun", ["run", script, ...shardArgs(runner, shard)], {
    cwd: root,
    stdio: "inherit",
  });
  if (result.error) throw result.error;
  process.exitCode = result.status ?? 1;
}
