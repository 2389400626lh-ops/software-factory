/**
 * The factory's digests for skills and bundles. They are what a TaskProfile pins and what the
 * catalog's lock records, whichever backend serves the bytes.
 *
 * - A file manifest lists every file as `[path, sha256 hex, "f" | "x"]` ("x" for executable),
 *   sorted by path.
 * - A skill's digest is the SHA-256 of `{"files":…,"id":…,"kind":"skill","version":…}`.
 * - A bundle's digest is the SHA-256 of
 *   `{"agent":…,"files":…,"kind":"bundle","skills":[[id, version, digest], …],"version":…}`,
 *   with its skills in the bundle's order. So the pin covers every skill byte transitively.
 *
 * All JSON here is written with its keys in that order and no whitespace.
 */
import { createHash } from "node:crypto";
import type { ResourceFile } from "./types.ts";

export function sha256Hex(content: Uint8Array | string): string {
  return createHash("sha256").update(content).digest("hex");
}

export function sha256Ref(content: Uint8Array | string): string {
  return `sha256:${sha256Hex(content)}`;
}

export type ManifestEntry = [path: string, sha256: string, kind: "f" | "x"];

function byPath(a: { path: string }, b: { path: string }): number {
  return a.path < b.path ? -1 : a.path > b.path ? 1 : 0;
}

export function fileManifest(files: readonly ResourceFile[]): ManifestEntry[] {
  return [...files]
    .sort(byPath)
    .map((f) => [f.path, sha256Hex(f.content), f.executable ? "x" : "f"] as ManifestEntry);
}

export function skillDigest(id: string, version: string, files: readonly ResourceFile[]): string {
  const json = `{"files":${JSON.stringify(fileManifest(files))},"id":${JSON.stringify(id)},"kind":"skill","version":${JSON.stringify(version)}}`;
  return sha256Ref(json);
}

export type SkillPin = { id: string; version: string; digest: string };

export function bundleDigest(
  agent: string,
  version: string,
  files: readonly ResourceFile[],
  skills: readonly SkillPin[],
): string {
  const pins = skills.map((s) => [s.id, s.version, s.digest]);
  const json = `{"agent":${JSON.stringify(agent)},"files":${JSON.stringify(fileManifest(files))},"kind":"bundle","skills":${JSON.stringify(pins)},"version":${JSON.stringify(version)}}`;
  return sha256Ref(json);
}
