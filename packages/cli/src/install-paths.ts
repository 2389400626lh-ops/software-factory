import { realpathSync } from "node:fs";
import { posix, resolve, win32 } from "node:path";

export interface InstallPathOptions {
  /** Compiled executable, or null for a source run. Tests can supply a symlink. */
  executablePath?: string | null;
  checkoutRoot?: string;
}

const moduleRoot = resolve(import.meta.dirname, "../../..");

/**
 * Whether a module URL is inside a Bun standalone executable's embedded filesystem: `/$bunfs/`
 * on macOS and Linux, the virtual `B:\~BUN\` drive on Windows.
 */
export function isEmbeddedModuleUrl(url: string): boolean {
  return url.startsWith("file:///$bunfs/") || /^file:\/\/\/B:\/(~BUN|%7EBUN)\//i.test(url);
}

/** Bun's standalone executables load this module from the embedded filesystem. */
export const isCompiled = Boolean(process.versions.bun) && isEmbeddedModuleUrl(import.meta.url);

export interface InstallPrefixHost {
  platform?: NodeJS.Platform;
  /** Resolves symlinks; defaults to `realpathSync.native`. */
  realpath?: (path: string) => string;
}

/**
 * The release prefix of a compiled executable: `<prefix>/bin/factory` on macOS and Linux,
 * `<prefix>\bin\factory.exe` on Windows. Symlinks (a `factory` on PATH, a Homebrew or npm shim)
 * resolve to the real binary first. If the path cannot be resolved (a removed file, a mapped
 * or network drive realpath rejects), the absolute path as given decides the prefix.
 */
export function installPrefix(
  executablePath: string | null = isCompiled ? process.execPath : null,
  host: InstallPrefixHost = {},
): string | undefined {
  if (executablePath === null || executablePath === "") return undefined;
  const path = (host.platform ?? process.platform) === "win32" ? win32 : posix;
  let real: string;
  try {
    real = (host.realpath ?? realpathSync.native)(executablePath);
  } catch {
    real = path.resolve(executablePath);
  }
  return path.dirname(path.dirname(real));
}

export function checkoutRoot(override?: string): string {
  return override === undefined ? moduleRoot : resolve(override);
}
