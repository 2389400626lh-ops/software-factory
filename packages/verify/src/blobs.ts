/**
 * A `BlobStore` (packages/workflow/src/contract.ts) over 1a's evidence directory: content files
 * are `<dir>/sha256-<hex>`, the same names `directoryEvidenceSink` writes, so gate evidence and
 * run artifacts (plans, triage results, transcripts, resume bundles, gate feedback) share one
 * content-addressed directory and the server can serve any of them by hash.
 *
 * - Content-addressed: the hash is SHA-256 of the bytes. A file appears under its final name only
 *   complete (written to a temporary file in the same directory, flushed, renamed), and a file
 *   already there is checked against its hash and replaced when it doesn't match.
 * - Idempotent: storing the same bytes twice is a no-op. The first media type stored for a hash
 *   is kept (`<dir>/sha256-<hex>.type`); a second `put` with another type doesn't change it.
 * - `get` re-hashes what it reads, so a damaged file is reported as missing, never as content.
 *   Evidence written by `directoryEvidenceSink` has no type file and reads as
 *   `application/octet-stream`; `blobEvidenceSink` stores evidence through the blob store, with
 *   its media type.
 */
import { mkdir, open, readFile, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import type { EvidenceSink } from "@agentrail/gates";
import type { BlobStore } from "@agentrail/workflow";

const HASH = /^sha256:([a-f0-9]{64})$/;
/** `type/subtype` with optional parameters, printable ASCII. */
const MEDIA_TYPE = /^[A-Za-z0-9][\w.+-]*\/[A-Za-z0-9][\w.+-]*(?:\s*;\s*[\w.+-]+=[\w.+"-]+)*$/;
export const UNKNOWN_MEDIA_TYPE = "application/octet-stream";

async function hexOf(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", bytes as Uint8Array<ArrayBuffer>);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

const bytesOf = (content: Uint8Array | string) =>
  typeof content === "string" ? new TextEncoder().encode(content) : content;

async function readOrNull(path: string): Promise<Uint8Array | null> {
  try {
    return await readFile(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

/** Writes `bytes` to `path` through a temporary file in the same directory. */
async function writeAtomic(dir: string, path: string, label: string, bytes: Uint8Array) {
  const nonce = [...crypto.getRandomValues(new Uint8Array(6))]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
  const partial = join(dir, `.partial-${label}-${nonce}`);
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
}

export function directoryBlobStore(dir: string): BlobStore {
  let ready: Promise<unknown> | undefined;
  const prepare = () => {
    ready ??= mkdir(dir, { recursive: true, mode: 0o700 });
    return ready;
  };
  return {
    async put(content, mediaType) {
      if (typeof mediaType !== "string" || mediaType.length > 255 || !MEDIA_TYPE.test(mediaType))
        throw new TypeError(`not a media type: ${JSON.stringify(mediaType)}`);
      await prepare();
      const bytes = bytesOf(content);
      const hex = await hexOf(bytes);
      const path = join(dir, `sha256-${hex}`);
      const existing = await readOrNull(path);
      if (existing === null || existing.length !== bytes.length || (await hexOf(existing)) !== hex)
        await writeAtomic(dir, path, hex.slice(0, 16), bytes);
      const typePath = `${path}.type`;
      if ((await readOrNull(typePath)) === null)
        await writeAtomic(dir, typePath, `${hex.slice(0, 16)}-type`, bytesOf(mediaType));
      return `sha256:${hex}`;
    },
    async get(hash) {
      const hex = HASH.exec(hash)?.[1];
      if (!hex) return null;
      const path = join(dir, `sha256-${hex}`);
      const content = await readOrNull(path);
      if (content === null || (await hexOf(content)) !== hex) return null;
      const type = await readOrNull(`${path}.type`);
      const mediaType = type === null ? "" : new TextDecoder().decode(type).trim();
      return { content, mediaType: MEDIA_TYPE.test(mediaType) ? mediaType : UNKNOWN_MEDIA_TYPE };
    },
  };
}

/** Gate evidence stored through a blob store, so it keeps its media type and can be served. */
export function blobEvidenceSink(blobs: BlobStore): EvidenceSink {
  return {
    async put(input) {
      const hash = await blobs.put(input.content, input.mediaType);
      return { hash, kind: input.kind, label: input.label, mediaType: input.mediaType };
    },
  };
}
