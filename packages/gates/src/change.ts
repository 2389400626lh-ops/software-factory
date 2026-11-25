/** Facts the static gates read off a Change. */
import type { Change } from "./contract.ts";

/**
 * Every path the change touches, in file order, without duplicates. A rename touches both its
 * old and its new path: moving a file out of a protected directory changes that directory.
 */
export function touchedPaths(change: Change): string[] {
  const seen = new Set<string>();
  for (const file of change.files) {
    seen.add(file.path);
    if (file.previousPath !== undefined && file.previousPath !== "") seen.add(file.previousPath);
  }
  return [...seen];
}

export type DiffStat = { files: number; added: number; removed: number; lines: number };

/** Files and lines changed. Binary files count as files with no lines. */
export function diffStat(change: Change): DiffStat {
  let added = 0;
  let removed = 0;
  for (const file of change.files) {
    added += Math.max(0, file.added);
    removed += Math.max(0, file.removed);
  }
  return { files: change.files.length, added, removed, lines: added + removed };
}

/** The command that lists the change's files locally. */
export function reproduceDiff(change: Change, flag = "--stat"): string {
  return `git diff ${flag} ${change.base.sha}...${change.head.sha}`;
}
