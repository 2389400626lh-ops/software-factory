import { readdirSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import cliPackage from "../../packages/cli/package.json" with { type: "json" };

export const version = cliPackage.version;

export const ROOT = resolve(import.meta.dirname, "../..");
export const DEFAULT_OUT = join(ROOT, "dist/release");
export const TARGETS = ["darwin-arm64", "darwin-x64", "linux-x64", "linux-arm64"] as const;
export type Target = (typeof TARGETS)[number];

function isTarget(target: string): target is Target {
  return TARGETS.some((supported) => supported === target);
}

export function hostTarget(): Target {
  const host = `${process.platform}-${process.arch}`;
  if (!isTarget(host)) throw new Error(`unsupported release host: ${host}`);
  return host;
}

export function selectTargets(all: boolean, list: string | undefined): readonly Target[] {
  if (all && list !== undefined) throw new Error("choose either --all or --targets");
  if (all) return TARGETS;
  if (list === undefined) return [hostTarget()];
  return [
    ...new Set(
      list.split(",").map((target) => {
        if (!isTarget(target)) throw new Error(`unsupported release target: "${target}"`);
        return target;
      }),
    ),
  ];
}

export function layout(target: Target) {
  const directory = `factory-${version}-${target}`;
  return {
    directory,
    archive: `${directory}.tar.gz`,
    factory: "bin/factory",
    factoryNet: "bin/factory-net",
    web: "share/factory/web",
    gateway: "share/factory/gateway",
  };
}

/** Relative paths, including the top-level directory, in byte order. */
export function archiveEntries(cwd: string, directory: string): string[] {
  const entries: string[] = [directory];
  for (const entry of readdirSync(join(cwd, directory), { withFileTypes: true, recursive: true })) {
    const path = join(entry.parentPath, entry.name);
    if (!entry.isDirectory() && !entry.isFile())
      throw new Error(`unexpected archive entry: ${path}`);
    entries.push(relative(cwd, path));
  }
  return entries.sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)));
}
