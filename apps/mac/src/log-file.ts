/**
 * The engine's log: a file in ~/Library/Logs/<app>/ that Console.app can open, capped in size
 * (one previous file is kept as `.1`), plus the last lines in memory for the menu.
 */
import { appendFileSync, mkdirSync, renameSync, rmSync, statSync } from "node:fs";
import { dirname } from "node:path";

export interface LogFile {
  readonly path: string;
  write(line: string): void;
  /** The last lines written, oldest first. */
  tail(): string[];
}

export function logFile(
  path: string,
  options: { maxBytes?: number; keepLines?: number; now?: () => Date } = {},
): LogFile {
  const maxBytes = options.maxBytes ?? 5 * 1024 * 1024;
  const keep = options.keepLines ?? 200;
  const now = options.now ?? (() => new Date());
  const recent: string[] = [];
  let size = -1;
  let broken = false;
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });

  return {
    path,
    write(line: string) {
      const text = `${now().toISOString()} ${line}`;
      recent.push(text);
      if (recent.length > keep) recent.shift();
      if (broken) return;
      try {
        if (size < 0) {
          try {
            size = statSync(path).size;
          } catch {
            size = 0;
          }
        }
        if (size > maxBytes) {
          rmSync(`${path}.1`, { force: true });
          renameSync(path, `${path}.1`);
          size = 0;
        }
        const bytes = `${text}\n`;
        appendFileSync(path, bytes, { mode: 0o600 });
        size += Buffer.byteLength(bytes);
      } catch {
        // A full disk must not take the app down; the lines stay in memory.
        broken = true;
      }
    },
    tail: () => [...recent],
  };
}
