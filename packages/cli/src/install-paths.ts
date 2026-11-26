import { existsSync, realpathSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

export interface InstallPathOptions {
  /** Compiled executable, or null for a source run. Tests can supply a symlink. */
  executablePath?: string | null;
  checkoutRoot?: string;
}

const moduleRoot = resolve(import.meta.dirname, "../../..");

/** Bun's standalone executables load this module from the embedded filesystem. */
export const isCompiled =
  Boolean(process.versions.bun) && import.meta.url.startsWith("file:///$bunfs/");

export function installPrefix(executablePath = isCompiled ? process.execPath : null) {
  return executablePath === null ? undefined : dirname(dirname(realpathSync(executablePath)));
}

export function checkoutRoot(prefix: string | undefined, override?: string): string {
  if (override !== undefined) return override;
  if (!isCompiled) return moduleRoot;
  // A standalone build can also be run in a checkout or built under packages/cli/dist.
  for (const start of [process.cwd(), prefix]) {
    if (!start) continue;
    let candidate = start;
    while (true) {
      if (existsSync(join(candidate, "go/factory-net/Dockerfile.gateway"))) return candidate;
      const parent = dirname(candidate);
      if (parent === candidate) break;
      candidate = parent;
    }
  }
  return moduleRoot;
}
