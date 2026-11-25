/**
 * Evidence sinks: gate logs, JUnit reports and findings, stored by content hash. The returned
 * link (`sha256:<hex>`) goes on the gate result and the evidence card.
 */
import { mkdir, writeFile } from "node:fs/promises";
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

/** Writes each item once, as `<dir>/sha256-<hex>`. The directory is created `0700`. */
export function directoryEvidenceSink(dir: string): EvidenceSink {
  let ready: Promise<unknown> | undefined;
  return {
    async put(input) {
      ready ??= mkdir(dir, { recursive: true, mode: 0o700 });
      await ready;
      const bytes = bytesOf(input.content);
      const hex = await hashOf(bytes);
      try {
        await writeFile(join(dir, `sha256-${hex}`), bytes, { flag: "wx", mode: 0o600 });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      }
      return link(hex, input);
    },
  };
}
