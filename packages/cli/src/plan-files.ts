/**
 * The files in `.factory/` that aren't YAML documents but still decide what the factory does: a
 * `protected_paths` gate's `paths_file`, a judge's rubric. `factory plan` lists the ones that
 * differ between the two sides, with the lines that were added and removed when they are text.
 *
 * `.schemas/` is left out: `factory schemas` generates it, and no gate reads it.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { SCHEMA_DIR } from "./editor.ts";
import type { Workspace } from "./workspace.ts";

export interface FileChange {
  /** Display path, such as `.factory/policy/protected-paths.txt`. */
  path: string;
  status: "added" | "removed" | "changed";
  /** Lines only the new side has, and lines only the old side has; empty for a binary file. */
  added: string[];
  removed: string[];
  /** True when the file isn't text, or has more differing lines than are listed. */
  truncated: boolean;
}

const MAX_LINES = 40;
const MAX_TEXT_BYTES = 512 * 1024;

function read(ws: Workspace | undefined, rel: string): Buffer | undefined {
  if (ws === undefined || !ws.otherFiles.has(rel)) return undefined;
  try {
    return readFileSync(join(ws.root, rel));
  } catch {
    return undefined;
  }
}

const isText = (b: Buffer) => b.length <= MAX_TEXT_BYTES && !b.includes(0);

/** The lines of a text file that carry content, without trailing whitespace. */
function lines(b: Buffer | undefined): string[] {
  if (b === undefined) return [];
  return b
    .toString("utf8")
    .split(/\r?\n/)
    .map((l) => l.trimEnd())
    .filter((l) => l !== "");
}

/** The non-YAML files that differ between two loaded `.factory/` directories. */
export function diffOtherFiles(
  before: Workspace | undefined,
  after: Workspace | undefined,
): FileChange[] {
  const tracked = (rel: string) => !rel.startsWith(`${SCHEMA_DIR}/`);
  const names = [...new Set([...(before?.otherFiles ?? []), ...(after?.otherFiles ?? [])])]
    .filter(tracked)
    .sort();
  const display = (after ?? before)?.rootDisplay ?? ".factory";
  const out: FileChange[] = [];
  for (const rel of names) {
    const a = read(before, rel);
    const b = read(after, rel);
    if (a !== undefined && b !== undefined && a.equals(b)) continue;
    if (a === undefined && b === undefined) continue;
    const status = a === undefined ? "added" : b === undefined ? "removed" : "changed";
    const text = (a === undefined || isText(a)) && (b === undefined || isText(b));
    const old = text ? lines(a) : [];
    const now = text ? lines(b) : [];
    const oldSet = new Set(old);
    const nowSet = new Set(now);
    const added = now.filter((l) => !oldSet.has(l));
    const removed = old.filter((l) => !nowSet.has(l));
    out.push({
      path: `${display}/${rel}`,
      status,
      added: added.slice(0, MAX_LINES),
      removed: removed.slice(0, MAX_LINES),
      truncated: !text || added.length > MAX_LINES || removed.length > MAX_LINES,
    });
  }
  return out;
}
