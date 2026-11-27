/**
 * The content-addressed mirror (architecture plan §5.7): verified bundles and skills keyed by
 * (kind, id, version, digest), so offline runs, air-gapped runs and replays resolve while the
 * catalog or ARR can't be reached.
 *
 * A mirror stores and returns bytes; it decides nothing. The resolver recomputes every digest of
 * what it returns, and refuses a copy that doesn't match its key. A damaged copy is never
 * replaced by fetching again: a person removes it.
 */
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { SkillPin } from "./digest.ts";
import { sha256Hex } from "./digest.ts";
import type { Provenance, ResourceFile } from "./types.ts";

export type MirrorKey = {
  kind: "bundle" | "skill";
  id: string;
  version: string;
  digest: string;
};

export type MirrorEntry = {
  files: ResourceFile[];
  /** A bundle's skills, in its order, each also in the mirror by its own key. */
  skills?: SkillPin[];
  /** Where the bytes first came from. */
  provenance: Provenance;
};

export interface ResourceMirror {
  /** The copy kept under `key`, or undefined. Throws when a copy is there but can't be read. */
  get(key: MirrorKey): Promise<MirrorEntry | undefined>;
  put(key: MirrorKey, entry: MirrorEntry): Promise<void>;
}

const keyOf = (k: MirrorKey) => `${k.kind}\0${k.id}\0${k.version}\0${k.digest}`;

const copy = (entry: MirrorEntry): MirrorEntry => structuredClone(entry);

/** A mirror in memory, for tests and short-lived processes. */
export function createMemoryMirror(): ResourceMirror & { entries: Map<string, MirrorEntry> } {
  const entries = new Map<string, MirrorEntry>();
  return {
    entries,
    async get(key) {
      const found = entries.get(keyOf(key));
      return found ? copy(found) : undefined;
    },
    async put(key, entry) {
      entries.set(keyOf(key), copy(entry));
    },
  };
}

type StoredEntry = {
  key: MirrorKey;
  files: { path: string; sha256: string; executable?: true }[];
  skills?: SkillPin[];
  provenance: Provenance;
};

const hexOf = (digest: string) => digest.replace(/^sha256:/, "");

/**
 * A mirror on disk:
 *
 * - `blobs/sha256/<hex>`: file contents by their SHA-256;
 * - `entries/<kind>/<digest hex>.json`: an entry's key, files (path, blob, executable bit),
 *   skills and provenance.
 *
 * Writes go to a temporary name first and are renamed into place, so a reader sees a whole entry
 * or none.
 */
export function createFsMirror(dir: string): ResourceMirror {
  const blobPath = (hex: string) => join(dir, "blobs", "sha256", hex);
  const entryPath = (key: MirrorKey) => join(dir, "entries", key.kind, `${hexOf(key.digest)}.json`);
  let counter = 0;
  async function atomicWrite(path: string, content: Uint8Array | string): Promise<void> {
    const tmp = `${path}.tmp-${process.pid}-${counter++}`;
    await writeFile(tmp, content, { mode: 0o600 });
    await rename(tmp, path);
  }
  return {
    async get(key) {
      let raw: string;
      try {
        raw = await readFile(entryPath(key), "utf8");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
        throw error;
      }
      const stored = JSON.parse(raw) as StoredEntry;
      if (
        stored.key?.kind !== key.kind ||
        stored.key.id !== key.id ||
        stored.key.version !== key.version ||
        stored.key.digest !== key.digest
      ) {
        throw new Error(`the mirror's entry ${entryPath(key)} is for another resource`);
      }
      const files: ResourceFile[] = [];
      for (const f of stored.files) {
        if (!/^[a-f0-9]{64}$/.test(f.sha256)) throw new Error(`bad blob name ${f.sha256}`);
        files.push({
          path: f.path,
          content: new Uint8Array(await readFile(blobPath(f.sha256))),
          ...(f.executable ? { executable: true } : {}),
        });
      }
      return {
        files,
        ...(stored.skills ? { skills: stored.skills } : {}),
        provenance: stored.provenance,
      };
    },
    async put(key, entry) {
      await mkdir(join(dir, "blobs", "sha256"), { recursive: true, mode: 0o700 });
      await mkdir(join(dir, "entries", key.kind), { recursive: true, mode: 0o700 });
      const files: StoredEntry["files"] = [];
      for (const f of entry.files) {
        const hex = sha256Hex(f.content);
        await atomicWrite(blobPath(hex), f.content);
        files.push({
          path: f.path,
          sha256: hex,
          ...(f.executable ? { executable: true as const } : {}),
        });
      }
      const stored: StoredEntry = {
        key,
        files,
        ...(entry.skills ? { skills: entry.skills } : {}),
        provenance: entry.provenance,
      };
      await atomicWrite(entryPath(key), `${JSON.stringify(stored, null, 2)}\n`);
    },
  };
}
