/**
 * A consistent copy of a live SQLite event store, for `factory findings`.
 *
 * SQLite's own snapshots (a read transaction, `VACUUM INTO`, the backup API) can't be used here:
 * `factory up` opens its store with `locking_mode=exclusive` and keeps the lock until it stops, so
 * any other connection, on Bun or on Node, gets "database is locked". The store is read as files
 * instead, and the copy must be one state the files were really in together.
 *
 * The files (the database and its `-journal`, `-wal` and `-shm`) are read as a group, again and
 * again, until two reads in a row are byte for byte the same. Each group is read in order, so when
 * the database and its journal are each the same in both reads, the journal read in between came
 * while the database held exactly those bytes. Such a pair is what a crash at that moment would
 * have left on disk, and SQLite recovers it when the copy opens: a hot journal (a transaction in
 * progress) is rolled back, which gives the last committed state. A writer that commits between
 * the two reads only costs another read.
 */
import { readFile, writeFile } from "node:fs/promises";

/** The files that make up a SQLite database, as suffixes of its path. */
export const SQLITE_FILES = ["", "-journal", "-wal", "-shm"] as const;

/** Reads a file, or undefined when it doesn't exist. */
export type ReadStoreFile = (path: string) => Promise<Uint8Array | undefined>;

export const readStoreFile: ReadStoreFile = async (path) => {
  try {
    return await readFile(path);
  } catch (error) {
    if ((error as { code?: unknown }).code === "ENOENT") return undefined;
    throw error;
  }
};

export interface SnapshotOptions {
  /** Reads one file. Default: from disk. Tests pass one that lets a writer in between reads. */
  read?: ReadStoreFile;
  /** Reads of the group before giving up. Default: 50. */
  attempts?: number;
  /** Waits between reads that differ. Default: 20 ms. */
  pause?: () => Promise<void>;
}

type Group = (Uint8Array | undefined)[];

const same = (a: Group, b: Group) =>
  a.every((file, i) => {
    const other = b[i];
    if (file === undefined || other === undefined) return file === other;
    return Buffer.from(file.buffer, file.byteOffset, file.byteLength).equals(other);
  });

/**
 * Copies the SQLite database at `path` (and its journal) to `copy` as one consistent state. Fails
 * when the files never read the same twice in a row.
 */
export async function snapshotSqlite(
  path: string,
  copy: string,
  options: SnapshotOptions = {},
): Promise<void> {
  const read = options.read ?? readStoreFile;
  const attempts = options.attempts ?? 50;
  const pause = options.pause ?? (() => new Promise<void>((done) => setTimeout(done, 20)));
  const readGroup = async (): Promise<Group> => {
    const group: Group = [];
    for (const suffix of SQLITE_FILES) group.push(await read(path + suffix));
    return group;
  };
  let previous = await readGroup();
  for (let attempt = 1; attempt < attempts; attempt++) {
    const current = await readGroup();
    if (same(previous, current)) {
      if (current[0] === undefined) throw new Error(`${path} does not exist`);
      for (const [i, suffix] of SQLITE_FILES.entries()) {
        const file = current[i];
        if (file !== undefined) await writeFile(copy + suffix, file);
      }
      return;
    }
    previous = current;
    await pause();
  }
  throw new Error(`the store kept changing while it was read (${attempts} reads); try again`);
}
