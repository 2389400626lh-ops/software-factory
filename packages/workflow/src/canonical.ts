/** Canonical JSON and SHA-256 digests (`sha256:<hex>`), shared by compile and the run domain. */
import { createHash } from "node:crypto";
import type { Sha256 } from "@agentrail/contracts";

/** Sorted keys, no whitespace, `undefined` members dropped. The same value gives the same text. */
export function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value !== null && typeof value === "object") {
    const rec = value as Record<string, unknown>;
    const keys = Object.keys(rec)
      .filter((k) => rec[k] !== undefined)
      .sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${canonical(rec[k])}`).join(",")}}`;
  }
  if (typeof value === "bigint") return value.toString();
  return JSON.stringify(value) ?? "null";
}

export function sha256Hex(content: string | Uint8Array): string {
  return createHash("sha256").update(content).digest("hex");
}

/** `sha256:` + the hex SHA-256 of the canonical JSON of `value`. */
export function digestOf(value: unknown): Sha256 {
  return `sha256:${sha256Hex(canonical(value))}`;
}

/** `sha256:` + the hex SHA-256 of `content`'s bytes (a string as UTF-8). */
export function hashBytes(content: string | Uint8Array): Sha256 {
  return `sha256:${sha256Hex(content)}`;
}

/** The hash of a git change: over `{ baseCommit, commit, repo }` (contract.ts, `GitChange`). */
export function gitChangeHash(change: { repo: string; baseSha: string; headSha: string }): Sha256 {
  return digestOf({ baseCommit: change.baseSha, commit: change.headSha, repo: change.repo });
}

/** A JSON deep copy that drops `undefined`. */
export function plain<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}
