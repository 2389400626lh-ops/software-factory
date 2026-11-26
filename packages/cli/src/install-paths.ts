import { realpathSync } from "node:fs";
import { dirname, resolve } from "node:path";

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

export function checkoutRoot(override?: string): string {
  return override === undefined ? moduleRoot : resolve(override);
}
