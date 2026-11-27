import {
  closeSync,
  fsyncSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname } from "node:path";

/** factory up holds the state directory's exclusive writer lock. */
export function intakeCursor(path: string) {
  let current: number | undefined;
  try {
    current = JSON.parse(readFileSync(path, "utf8"));
    if (typeof current !== "number" || !Number.isSafeInteger(current) || current < 0)
      throw Error("Invalid intake cursor");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT")
      throw Error("Cannot load intake cursor");
  }

  return {
    get value() {
      return current;
    },
    save(value: number) {
      const temporary = `${path}.${crypto.randomUUID()}.tmp`;
      try {
        const fd = openSync(temporary, "wx", 0o600);
        try {
          writeFileSync(fd, JSON.stringify(value));
          fsyncSync(fd);
        } finally {
          closeSync(fd);
        }
        renameSync(temporary, path);
        const directory = openSync(dirname(path), "r");
        try {
          fsyncSync(directory);
        } finally {
          closeSync(directory);
        }
        current = value;
      } finally {
        rmSync(temporary, { force: true });
      }
    },
  };
}
