import { mkdir, open } from "node:fs/promises";
import { join } from "node:path";
import { sha256HexSync } from "@agentrail/gates";

/** All runs must use the same trusted directory on a filesystem supporting atomic O_EXCL.
 * Creation spends the attempt, even if the worker crashes before it can take a sample. */
export function holdoutClaims(directory: string) {
  return async (version: string): Promise<boolean> => {
    if (!version) return false;
    await mkdir(directory, { recursive: true, mode: 0o700 });
    try {
      const marker = await open(join(directory, sha256HexSync(version)), "wx", 0o600);
      try {
        await marker.sync();
      } finally {
        await marker.close();
      }
      // Persist the directory entry before disclosing a measurement.
      const parent = await open(directory, "r");
      try {
        await parent.sync();
      } finally {
        await parent.close();
      }
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
      throw error;
    }
  };
}
