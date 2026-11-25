/**
 * Evidence sinks: gate logs, JUnit reports and findings, stored by content hash. The returned
 * link (`sha256:<hex>`) goes on the gate result and the evidence card.
 */
import { mkdir, open, readFile, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import type { EvidenceLink, EvidenceSink } from "@agentrail/gates";

async function hashOf(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", bytes as Uint8Array<ArrayBuffer>);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

const bytesOf = (content: Uint8Array | string) =>
  typeof content === "string" ? new TextEncoder().encode(content) : content;

function link(hex: string, input: Parameters<EvidenceSink["put"]>[0]): EvidenceLink {
  return {
    hash: `sha256:${hex}`,
    kind: input.kind,
    label: input.label,
    mediaType: input.mediaType,
  };
}

/** Keeps evidence in memory for the life of the process. */
export function memoryEvidenceSink(): EvidenceSink & { readonly blobs: Map<string, Uint8Array> } {
  const blobs = new Map<string, Uint8Array>();
  return {
    blobs,
    async put(input) {
      const bytes = bytesOf(input.content);
      const hex = await hashOf(bytes);
      blobs.set(`sha256:${hex}`, bytes);
      return link(hex, input);
    },
  };
}

/** True when `path` already holds exactly the bytes named by `hex`. */
async function holds(path: string, hex: string, size: number): Promise<boolean> {
  let existing: Uint8Array;
  try {
    existing = await readFile(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
  return existing.length === size && (await hashOf(existing)) === hex;
}

/**
 * Writes each item once, as `<dir>/sha256-<hex>`. The directory is created `0700`, files `0600`.
 *
 * A file appears under its final name only complete (R1 finding EVD-01): the bytes go to a
 * temporary file in the same directory, are flushed, and the file is renamed into place, so a
 * process that stops mid-write leaves no file a later put would mistake for the evidence. A file
 * already under the final name is checked against its hash and replaced if it doesn't match (one
 * left by an older version, or damaged on disk).
 */
export function directoryEvidenceSink(dir: string): EvidenceSink {
  let ready: Promise<unknown> | undefined;
  return {
    async put(input) {
      ready ??= mkdir(dir, { recursive: true, mode: 0o700 });
      await ready;
      const bytes = bytesOf(input.content);
      const hex = await hashOf(bytes);
      const path = join(dir, `sha256-${hex}`);
      if (await holds(path, hex, bytes.length)) return link(hex, input);
      const nonce = [...crypto.getRandomValues(new Uint8Array(6))]
        .map((b) => b.toString(16).padStart(2, "0"))
        .join("");
      const partial = join(dir, `.partial-${hex.slice(0, 16)}-${nonce}`);
      try {
        const file = await open(partial, "wx", 0o600);
        try {
          await file.writeFile(bytes);
          await file.sync();
        } finally {
          await file.close();
        }
        await rename(partial, path);
      } catch (error) {
        await rm(partial, { force: true });
        throw error;
      }
      return link(hex, input);
    },
  };
}
