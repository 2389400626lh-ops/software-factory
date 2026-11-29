import { randomUUID } from "node:crypto";
import {
  cpSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";

export type Result<T> = { ok: true; value: T } | { ok: false; error: string };
export async function attempt<T>(operation: () => Promise<T> | T): Promise<Result<T>> {
  try {
    return { ok: true, value: await operation() };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}
export type Validator = (factoryDir: string) => Promise<void>;
export interface Change {
  path: string;
  action: "create" | "update" | "unchanged";
}
export const stat = (p: string) => lstatSync(p, { throwIfNoEntry: false });

export function regular(path: string) {
  const info = lstatSync(path);
  if (!info.isDirectory() && !info.isFile())
    throw new Error(`Expected a regular file or directory: ${path}`);
  return info;
}
export function safePath(path: string) {
  if (
    !path
      .split("/")
      .every(
        (part) =>
          part.length > 0 &&
          !part.startsWith(".") &&
          !/[<>:"|?*\\]/.test(part) &&
          !Array.from(part).some((c) => c.charCodeAt(0) < 32) &&
          !part.endsWith(" ") &&
          !part.endsWith(".") &&
          !/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part),
      )
  )
    throw new Error(`Unsafe path: ${path}`);
  return path;
}
export function put(root: string, path: string, bytes: Buffer): Change {
  safePath(path);
  const file = join(root, path);
  const exists = stat(file);
  if (exists && readFileSync(file).equals(bytes)) return { path, action: "unchanged" };
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, bytes);
  return { path, action: exists ? "update" : "create" };
}

function stamp(path: string): string {
  const info = lstatSync(path, { bigint: true, throwIfNoEntry: false });
  return info ? [info.dev, info.ino, info.ctimeNs, info.size].join(":") : "missing";
}

/** A nonempty directory is published as the lock so even a killed writer leaves an owner.
 * A recovering writer claims the unique dead owner's marker before touching its backup. */
function acquire(guard: string, scratch: string, target: string) {
  const candidate = join(scratch, "claim");
  const marker = `owner-${process.pid}-${randomUUID()}`;
  mkdirSync(candidate, { mode: 0o700 });
  writeFileSync(join(candidate, marker), "");
  try {
    renameSync(candidate, guard);
    return;
  } catch (error) {
    if (!stat(guard)?.isDirectory()) throw error;
  }
  const names = readdirSync(guard).filter((name) => /^owner-[1-9][0-9]*-[a-f0-9-]{36}$/.test(name));
  const owner = names[0];
  if (!owner || names.length !== 1) throw new Error("Unrecognized .factory write lock");
  const pid = Number(owner.split("-")[1]);
  try {
    process.kill(pid, 0);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ESRCH") {
      // Only one concurrent recovery can rename this particular marker.
      renameSync(join(guard, owner), join(guard, marker));
      const previous = join(guard, "previous");
      if (stat(previous) && !stat(target)) {
        if (!stat(previous)?.isDirectory()) throw new Error("Invalid .factory backup");
        renameSync(previous, target);
      }
      // Keep the abandoned trees outside the lock until the new operation completes.
      for (const path of ["previous", ".factory"]) {
        if (stat(join(guard, path))) renameSync(join(guard, path), join(scratch, path));
      }
      return;
    }
  }
  throw new Error(".factory has an active writer. Retry after it finishes.");
}

/** Validate a private copy on the destination filesystem before publishing. */
export async function transaction<T>(
  repo: string,
  prepare: (stage: string) => Promise<{ value: T; changed: boolean; lockOnly?: boolean }>,
) {
  const target = join(repo, ".factory");
  const guard = join(repo, ".factory-write-lock");
  const scratch = mkdtempSync(join(repo, ".factory-stage-"));
  let held = false;
  let backup = false;
  const previous = join(guard, "previous");
  try {
    acquire(guard, scratch, target);
    held = true;
    const stage = join(guard, ".factory");
    const existing = stat(target);
    const observed = new Map<string, string>();
    if (existing) {
      if (!existing.isDirectory()) throw new Error("Expected .factory directory");
      cpSync(target, stage, {
        recursive: true,
        filter: (path) => {
          regular(path);
          observed.set(path, stamp(path));
          return true;
        },
      });
    } else mkdirSync(stage);
    const result = await prepare(stage);
    if (!result.changed) return result.value;
    // Editors and git do not take our guard. Publishing their older copy would lose work.
    if ((!existing && stat(target)) || [...observed].some(([path, last]) => stamp(path) !== last))
      throw new Error(".factory changed during validation. Retry the operation.");
    if (result.lockOnly && existing) {
      renameSync(join(stage, "factory.lock"), join(target, "factory.lock"));
      return result.value;
    }
    if (result.lockOnly) {
      const lock = readFileSync(join(stage, "factory.lock"));
      rmSync(stage, { recursive: true });
      mkdirSync(stage);
      put(stage, "factory.lock", lock);
    }
    if (existing) {
      renameSync(target, previous);
      backup = true;
    }
    try {
      renameSync(stage, target);
    } catch (error) {
      if (backup) {
        renameSync(previous, target);
        backup = false;
      }
      throw error;
    }
    backup = false;
    return result.value;
  } finally {
    // Leave the guarded backup available for recovery if restoring it failed.
    if (held && !backup) renameSync(guard, join(scratch, "finished"));
    rmSync(scratch, { recursive: true, force: true });
  }
}
