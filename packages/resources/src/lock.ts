/**
 * The git catalog's lockfile, `.factory/resources/resources.lock.json`:
 *
 * ```json
 * {
 *   "lockVersion": 1,
 *   "bundles": { "acme/web-bugfix@1.4.2": "sha256:…" },
 *   "skills": { "acme/tdd@1.0.0": "sha256:…" }
 * }
 * ```
 *
 * It records the factory digest (`digest.ts`) of every approved bundle and skill. It changes only
 * by pull request, with the content it covers, and `lockCatalogDirectory` writes it.
 */
import { readdir, readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { bundleDigest, type SkillPin, skillDigest } from "./digest.ts";
import { ID, isDigest, parseManifest, VERSION } from "./rules.ts";
import type { ResourceFile } from "./types.ts";

export const LOCK_FILE = "resources.lock.json";

export type CatalogLock = {
  lockVersion: 1;
  bundles: Record<string, string>;
  skills: Record<string, string>;
};

export const pinKey = (id: string, version: string): string => `${id}@${version}`;

function keyOk(key: string): boolean {
  const at = key.lastIndexOf("@");
  return at > 0 && ID.test(key.slice(0, at)) && VERSION.test(key.slice(at + 1));
}

export function parseLock(
  text: string,
): { ok: true; value: CatalogLock } | { ok: false; message: string } {
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch (error) {
    return { ok: false, message: `${LOCK_FILE}: ${(error as Error).message}` };
  }
  const doc = (typeof data === "object" && data !== null ? data : {}) as Record<string, unknown>;
  if (doc.lockVersion !== 1) return { ok: false, message: `${LOCK_FILE}: lockVersion must be 1` };
  const out: CatalogLock = { lockVersion: 1, bundles: {}, skills: {} };
  for (const part of ["bundles", "skills"] as const) {
    const table = doc[part] ?? {};
    if (typeof table !== "object" || table === null || Array.isArray(table)) {
      return { ok: false, message: `${LOCK_FILE}: ${part} must be an object` };
    }
    for (const [key, digest] of Object.entries(table)) {
      if (!keyOk(key) || !isDigest(digest)) {
        return {
          ok: false,
          message: `${LOCK_FILE}: ${part}.${key} must map '<namespace>/<name>@<version>' to a sha256 digest`,
        };
      }
      out[part][key] = digest;
    }
  }
  const extra = Object.keys(doc).find((k) => !["lockVersion", "bundles", "skills"].includes(k));
  if (extra) return { ok: false, message: `${LOCK_FILE} has an unknown key ${extra}` };
  return { ok: true, value: out };
}

/** The lock as committed: sorted keys, two-space indent, a final newline. */
export function formatLock(lock: CatalogLock): string {
  const sorted = (t: Record<string, string>) =>
    Object.fromEntries(
      Object.keys(t)
        .sort()
        .map((k) => [k, t[k]]),
    );
  return `${JSON.stringify(
    { lockVersion: 1, bundles: sorted(lock.bundles), skills: sorted(lock.skills) },
    null,
    2,
  )}\n`;
}

export type CatalogContent = {
  bundles: { id: string; version: string; files: ResourceFile[] }[];
  skills: { id: string; version: string; files: ResourceFile[] }[];
};

/** Computes the lock for a catalog's content. A bundle naming a skill the catalog lacks throws. */
export function computeLock(content: CatalogContent): CatalogLock {
  const lock: CatalogLock = { lockVersion: 1, bundles: {}, skills: {} };
  for (const s of content.skills) {
    lock.skills[pinKey(s.id, s.version)] = skillDigest(s.id, s.version, s.files);
  }
  for (const b of content.bundles) {
    const manifest = parseManifest(b.files);
    if (!manifest.ok) throw new Error(`bundle ${pinKey(b.id, b.version)}: ${manifest.message}`);
    const pins: SkillPin[] = manifest.value.skills.map((s) => {
      const digest = lock.skills[pinKey(s.id, s.version)];
      if (!digest) {
        throw new Error(
          `bundle ${pinKey(b.id, b.version)} names ${pinKey(s.id, s.version)}, which the catalog lacks`,
        );
      }
      return { ...s, digest };
    });
    lock.bundles[pinKey(b.id, b.version)] = bundleDigest(b.id, b.version, b.files, pins);
  }
  return lock;
}

async function walk(dir: string, prefix = ""): Promise<ResourceFile[]> {
  const out: ResourceFile[] = [];
  for (const entry of (await readdir(dir, { withFileTypes: true })).sort((a, b) =>
    a.name < b.name ? -1 : 1,
  )) {
    const path = prefix ? `${prefix}/${entry.name}` : entry.name;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...(await walk(full, path)));
    else if (entry.isFile()) {
      const mode = (await stat(full)).mode;
      out.push({
        path,
        content: new Uint8Array(await readFile(full)),
        ...(mode & 0o111 ? { executable: true } : {}),
      });
    } else throw new Error(`${full} isn't a plain file`);
  }
  return out;
}

async function entries(
  dir: string,
): Promise<{ id: string; version: string; files: ResourceFile[] }[]> {
  const out: { id: string; version: string; files: ResourceFile[] }[] = [];
  const names = async (d: string) => {
    try {
      return (await readdir(d, { withFileTypes: true }))
        .filter((e) => e.isDirectory())
        .map((e) => e.name)
        .sort();
    } catch {
      return [];
    }
  };
  for (const ns of await names(dir)) {
    for (const name of await names(join(dir, ns))) {
      for (const version of await names(join(dir, ns, name))) {
        out.push({ id: `${ns}/${name}`, version, files: await walk(join(dir, ns, name, version)) });
      }
    }
  }
  return out;
}

/**
 * The lock for a catalog directory on disk (`.factory/resources`, with `bundles/` and `skills/`
 * laid out as `<namespace>/<name>/<version>/`). Git keeps only the executable bit, so the lock
 * written here matches what the git catalog reads back after the commit.
 */
export async function lockCatalogDirectory(root: string): Promise<CatalogLock> {
  return computeLock({
    bundles: await entries(join(root, "bundles")),
    skills: await entries(join(root, "skills")),
  });
}
