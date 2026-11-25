/**
 * Runs the Electrobun CLI (the `electrobun` npm package, a bootstrap for Hutch, Electrobun's
 * toolchain manager) in apps/mac/shell, with every download kept inside apps/mac/.hutch-home
 * instead of ~/.hutch. The bootstrap fetches Hutch, Bun and Electrobun's core from Electrobun's
 * GitHub Releases on first use and checks each one's SHA-256 against the release index.
 */
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";

export const macDir = resolve(import.meta.dirname, "..");
export const shellDir = join(macDir, "shell");
export const repoDir = resolve(macDir, "..", "..");

export function hutchEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  return {
    ...process.env,
    HUTCH_HOME: process.env.HUTCH_HOME ?? join(macDir, ".hutch-home"),
    ...extra,
  };
}

/** Runs `electrobun <args>` in the shell project; returns the exit code. */
export function electrobun(args: string[], env: NodeJS.ProcessEnv = hutchEnv()): number {
  const pkg = createRequire(join(macDir, "package.json")).resolve("electrobun/package.json");
  const cli = join(dirname(pkg), "bin", "electrobun.cjs");
  const r = spawnSync(process.execPath, [cli, ...args], { cwd: shellDir, env, stdio: "inherit" });
  return r.status ?? 1;
}

export function run(cmd: string, args: string[], cwd = repoDir) {
  const r = spawnSync(cmd, args, { cwd, stdio: "inherit" });
  if (r.status !== 0) throw new Error(`${cmd} ${args.join(" ")} exited ${r.status}`);
}
