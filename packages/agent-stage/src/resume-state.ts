/**
 * Carrying a harness session across sandboxes (ADR-0001: resume in a fresh
 * box). After export, the bundle's state files are read out of the run-owned
 * config dir and stored as one blob; before resume, they are written into the
 * new box's config dir.
 *
 * A state file's path can depend on the sandbox (Claude Code keys sessions by
 * the absolute working directory), so restoring maps each of the old bundle's
 * `stateFiles` entries to the new session's entry at the same position: a
 * literal path is written there; a glob keeps the path the file was found at.
 */
import type { ResumeBundle } from "@agentrail/harness";
import { type Sandbox, SandboxError } from "@agentrail/sandbox";
import type { BlobStore } from "@agentrail/workflow";
import { fail, messageOf, ok, type Step } from "./errors.ts";

export const STATE_MEDIA_TYPE = "application/vnd.agentrail.harness-state+json";
const MAX_STATE_ENTRIES = 4096;
const MAX_LIST_BYTES = 1024 * 1024;
const MAX_STATE_BYTES = 64 * 1024 * 1024;

type Archive = {
  version: 1;
  files: { pattern: number; path: string; content: string }[];
};

const isGlob = (pattern: string) => /[*?[]/.test(pattern);

function segmentMatches(pattern: string, name: string): boolean {
  const escaped = pattern
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\*/g, "[^/]*")
    .replace(/\?/g, "[^/]");
  return new RegExp(`^${escaped}$`).test(name);
}

/** Expands a `stateFiles` pattern (`*`, `?` and `**`) against the sandbox, relative to `base`. */
async function expand(sandbox: Sandbox, base: string, pattern: string): Promise<string[]> {
  const segments = pattern.split("/").filter(Boolean);
  const found: string[] = [];
  let visited = 0;
  let listingBytes = MAX_LIST_BYTES;
  const list = async (dir: string): Promise<string[] | undefined> => {
    if (++visited > MAX_STATE_ENTRIES)
      throw new SandboxError("limit", "Too many harness state paths");
    try {
      const names = await sandbox.files.list(
        dir === "" ? base : `${base}/${dir}`,
        Math.max(1, listingBytes),
      );
      listingBytes -= Buffer.byteLength(JSON.stringify(names));
      if (listingBytes < 0)
        throw new SandboxError("limit", "Harness state listings exceed byte limit");
      return names;
    } catch (error) {
      if (error instanceof SandboxError && error.code === "limit") throw error;
      return undefined;
    }
  };
  const walk = async (dir: string, index: number): Promise<void> => {
    if (index === segments.length) {
      // A directory lists; a file doesn't. Only files are state.
      if ((await list(dir)) === undefined) found.push(dir);
      return;
    }
    const segment = segments[index] as string;
    const join = (name: string) => (dir === "" ? name : `${dir}/${name}`);
    if (segment === "**") {
      await walk(dir, index + 1);
      for (const name of (await list(dir)) ?? []) {
        if ((await list(join(name))) !== undefined) await walk(join(name), index);
      }
      return;
    }
    if (!isGlob(segment)) {
      await walk(join(segment), index + 1);
      return;
    }
    for (const name of (await list(dir)) ?? []) {
      if (segmentMatches(segment, name)) await walk(join(name), index + 1);
    }
  };
  await walk("", 0);
  return [...new Set(found)];
}

// Harness logs are UTF-8 JSONL. Escape sequences can split a credential or
// hide its word boundary. Decode escaped string literals before scrubbing
// them, preserving the surrounding JSON and all untouched bytes.
function redactState(content: Uint8Array, redact: (text: string) => string): string {
  const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(content);
  if (!text.includes("\\")) return redact(text);
  const scrubbed = text.replace(/"(?:[^"\\\r\n]|\\.)*"/g, (literal) => {
    if (!literal.includes("\\")) return literal;
    let decoded: string;
    try {
      decoded = JSON.parse(literal);
    } catch {
      return literal;
    }
    const clean = redact(decoded);
    return clean === decoded ? literal : JSON.stringify(clean);
  });
  return redact(scrubbed);
}

/**
 * Reads the bundle's state files from `configDir` (workspace-relative) and
 * stores them. Returns the bundle with `stateArchive` set, or unchanged when
 * there was nothing to keep.
 */
export async function archiveState(
  sandbox: Sandbox,
  configDir: string,
  bundle: ResumeBundle,
  blobs: BlobStore,
  redact: (text: string) => string,
): Promise<Step<ResumeBundle>> {
  try {
    const archive: Archive = { version: 1, files: [] };
    let bytes = 0;
    for (const [index, pattern] of bundle.stateFiles.entries()) {
      const paths = isGlob(pattern) ? await expand(sandbox, configDir, pattern) : [pattern];
      for (const path of paths) {
        let content: Uint8Array;
        try {
          content = await sandbox.files.read(`${configDir}/${path}`, MAX_STATE_BYTES - bytes + 1);
        } catch {
          continue; // Not written (yet): nothing to carry.
        }
        bytes += content.byteLength;
        if (bytes > MAX_STATE_BYTES) {
          return fail(
            "state_too_large",
            `the harness state is larger than ${MAX_STATE_BYTES} bytes`,
            false,
          );
        }
        archive.files.push({
          pattern: index,
          path: redact(path),
          content: Buffer.from(redactState(content, redact)).toString("base64"),
        });
      }
    }
    if (archive.files.length === 0) return ok(bundle);
    const hash = await blobs.put(JSON.stringify(archive), STATE_MEDIA_TYPE);
    return ok({ ...bundle, stateArchive: { hash, mediaType: STATE_MEDIA_TYPE } });
  } catch (error) {
    return fail(
      "state_archive_failed",
      `can't archive the harness state: ${messageOf(error)}`,
      true,
    );
  }
}

/**
 * Writes an archived bundle's state files into the new box's `configDir`,
 * where `stateFiles` (from the resumed session's own export) expects them.
 */
export async function restoreState(
  sandbox: Sandbox,
  configDir: string,
  bundle: ResumeBundle,
  stateFiles: readonly string[],
  blobs: BlobStore,
): Promise<Step<number>> {
  if (!bundle.stateArchive) return ok(0);
  let stored: Awaited<ReturnType<BlobStore["get"]>>;
  try {
    stored = await blobs.get(bundle.stateArchive.hash);
  } catch (error) {
    return fail("state_restore_failed", `can't read the harness state: ${messageOf(error)}`, true);
  }
  if (!stored)
    return fail(
      "state_missing",
      `the harness state ${bundle.stateArchive.hash} is not stored`,
      false,
    );
  let archive: Archive;
  try {
    archive = JSON.parse(new TextDecoder().decode(stored.content)) as Archive;
    if (archive.version !== 1 || !Array.isArray(archive.files)) throw new Error("unknown format");
  } catch (error) {
    return fail("state_invalid", `the harness state can't be read: ${messageOf(error)}`, false);
  }
  try {
    for (const file of archive.files) {
      const target = stateFiles[file.pattern];
      const path = target !== undefined && !isGlob(target) ? target : file.path;
      if (path.startsWith("/") || path.split("/").includes("..")) {
        return fail("state_invalid", `the harness state has an unsafe path ${path}`, false);
      }
      await sandbox.files.write(`${configDir}/${path}`, Buffer.from(file.content, "base64"));
    }
  } catch (error) {
    return fail("state_restore_failed", `can't write the harness state: ${messageOf(error)}`, true);
  }
  return ok(archive.files.length);
}
