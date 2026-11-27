/**
 * The rules resolved content must follow, whichever backend served it: safe paths, bounded size,
 * a `SKILL.md` per skill, a well-formed `bundle.yaml`, and text-only skills from search.
 */
import { parse as parseYaml } from "yaml";
import type { BundleMcpServer, ResourceFile } from "./types.ts";

/** One bundle's own files, or one skill's: at most this many files and bytes. */
export const MAX_FILES = 200;
export const MAX_BYTES = 4 * 1024 * 1024;
/** A bundle with all its skills: at most this many files and bytes in all. */
export const MAX_TOTAL_FILES = 1000;
export const MAX_TOTAL_BYTES = 16 * 1024 * 1024;
/** The skills and MCP servers one `bundle.yaml` may name. */
export const MAX_BUNDLE_SKILLS = 50;
export const MAX_BUNDLE_MCP = 32;
/** A skill search's query, in UTF-8 bytes; longer queries reach no backend. */
export const MAX_QUERY_BYTES = 1024;
/** The query words a catalog scores with; the rest are ignored. */
export const MAX_QUERY_WORDS = 32;
/** The approved skills one catalog search may read, and their `SKILL.md` bytes in all. */
export const MAX_SEARCH_SCAN = 1000;
export const MAX_SEARCH_BYTES = 16 * 1024 * 1024;
/** The candidates a resolver asks one search for. */
export const MAX_SEARCH_RESULTS = 100;

/** `<namespace>/<name>`, as `ArrBundle.agent` in the TaskProfile schema. */
export const ID = /^[a-z0-9][a-z0-9-]*\/[a-z0-9][a-z0-9._-]*$/;
/** `ArrBundle.version`. */
export const VERSION = /^[0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?$/;
/** `ExtraSkills.namespaces[]`. */
export const NAMESPACE = /^[a-z0-9](?:[a-z0-9._-]{0,61}[a-z0-9])?$/;
const SERVER = /^[a-z0-9](?:[a-z0-9._-]{0,61}[a-z0-9])?$/;
const DIGEST = /^sha256:[a-f0-9]{64}$/;

export const namespaceOf = (id: string): string => id.slice(0, id.indexOf("/"));
export const nameOf = (id: string): string => id.slice(id.indexOf("/") + 1);

export function isDigest(value: unknown): value is string {
  return typeof value === "string" && DIGEST.test(value);
}

/** A path inside a resource: relative, normalized, never escaping it. */
export function safeRelative(path: string): boolean {
  if (!path || path.startsWith("/") || path.includes("\0") || path.includes("\\")) return false;
  return path.split("/").every((s) => s !== "" && s !== "." && s !== "..");
}

/** Problems with a set of files, or undefined. */
export function checkFiles(what: string, files: readonly ResourceFile[]): string | undefined {
  if (files.length === 0) return `${what} has no files`;
  const total = files.reduce((n, f) => n + f.content.byteLength, 0);
  if (files.length > MAX_FILES || total > MAX_BYTES) {
    return `${what} is larger than ${MAX_FILES} files or ${MAX_BYTES} bytes`;
  }
  const seen = new Set<string>();
  for (const f of files) {
    if (!safeRelative(f.path)) return `${what} has an unsafe path ${JSON.stringify(f.path)}`;
    if (seen.has(f.path)) return `${what} lists ${f.path} twice`;
    seen.add(f.path);
  }
  return undefined;
}

const utf8 = new TextDecoder("utf-8", { fatal: true });

export function asText(content: Uint8Array): string | undefined {
  try {
    const text = utf8.decode(content);
    return text.includes("\0") ? undefined : text;
  } catch {
    return undefined;
  }
}

export type FrontMatter = { name?: string; description?: string };

/** Agent Skills front matter: a YAML block between `---` lines at the top of `SKILL.md`. */
export function frontMatter(text: string): FrontMatter | undefined {
  const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(text);
  if (!match) return undefined;
  try {
    const data = parseYaml(match[1] as string) as unknown;
    if (typeof data !== "object" || data === null) return undefined;
    const { name, description } = data as Record<string, unknown>;
    return {
      ...(typeof name === "string" ? { name } : {}),
      ...(typeof description === "string" ? { description: description.trim() } : {}),
    };
  } catch {
    return undefined;
  }
}

/** A skill's own problems, or undefined. Returns its description when it has one. */
export function checkSkill(
  id: string,
  files: readonly ResourceFile[],
): { ok: true; description?: string } | { ok: false; message: string } {
  const problem = checkFiles(`skill ${id}`, files);
  if (problem) return { ok: false, message: problem };
  const doc = files.find((f) => f.path === "SKILL.md");
  if (!doc) return { ok: false, message: `skill ${id} has no SKILL.md` };
  const text = asText(doc.content);
  if (text === undefined) return { ok: false, message: `skill ${id}: SKILL.md isn't UTF-8 text` };
  const meta = frontMatter(text);
  if (meta?.name !== undefined && meta.name !== nameOf(id)) {
    return {
      ok: false,
      message: `skill ${id}: SKILL.md names it ${JSON.stringify(meta.name)}, not ${nameOf(id)}`,
    };
  }
  return meta?.description ? { ok: true, description: meta.description } : { ok: true };
}

/**
 * A text skill, the only kind search may add (ADR-0003): plain UTF-8 files, none executable,
 * and Agent Skills front matter with a name and a description.
 */
export function checkTextSkill(id: string, files: readonly ResourceFile[]): string | undefined {
  const base = checkSkill(id, files);
  if (!base.ok) return base.message;
  for (const f of files) {
    if (f.executable) return `skill ${id}: ${f.path} is executable; text skills hold text only`;
    if (asText(f.content) === undefined) {
      return `skill ${id}: ${f.path} isn't UTF-8 text; text skills hold text only`;
    }
  }
  const meta = frontMatter(
    asText((files.find((f) => f.path === "SKILL.md") as ResourceFile).content) ?? "",
  );
  if (!meta?.name || !meta.description) {
    return `skill ${id}: SKILL.md has no front matter with a name and a description`;
  }
  return undefined;
}

export type SkillRefInManifest = { id: string; version: string };

export type BundleManifest = {
  agent: string;
  version: string;
  description?: string;
  skills: SkillRefInManifest[];
  prompts: string[];
  mcp: BundleMcpServer[];
};

export const MANIFEST = "bundle.yaml";
const MANIFEST_KEYS = new Set(["agent", "version", "description", "skills", "prompts", "mcp"]);

export function parseSkillPin(ref: unknown): SkillRefInManifest | undefined {
  if (typeof ref !== "string") return undefined;
  const at = ref.lastIndexOf("@");
  const id = ref.slice(0, at);
  const version = ref.slice(at + 1);
  return at > 0 && ID.test(id) && VERSION.test(version) ? { id, version } : undefined;
}

/** A gateway URL: https (or http on loopback), with no credentials in it. */
function gatewayUrl(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return undefined;
  }
  const loopback = ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname);
  if (url.protocol !== "https:" && !(url.protocol === "http:" && loopback)) return undefined;
  if (url.username || url.password || url.search || url.hash) return undefined;
  return raw;
}

/** Parses and checks a bundle's `bundle.yaml` against the files it came with. */
export function parseManifest(
  files: readonly ResourceFile[],
): { ok: true; value: BundleManifest } | { ok: false; message: string } {
  const file = files.find((f) => f.path === MANIFEST);
  if (!file) return { ok: false, message: `the bundle has no ${MANIFEST}` };
  const text = asText(file.content);
  let data: unknown;
  try {
    data = text === undefined ? undefined : parseYaml(text);
  } catch (error) {
    return { ok: false, message: `${MANIFEST}: ${(error as Error).message}` };
  }
  if (typeof data !== "object" || data === null || Array.isArray(data)) {
    return { ok: false, message: `${MANIFEST} isn't a YAML mapping` };
  }
  const doc = data as Record<string, unknown>;
  const extra = Object.keys(doc).find((k) => !MANIFEST_KEYS.has(k));
  if (extra) return { ok: false, message: `${MANIFEST} has an unknown key ${extra}` };
  if (typeof doc.agent !== "string" || !ID.test(doc.agent)) {
    return { ok: false, message: `${MANIFEST}: agent must be '<namespace>/<name>'` };
  }
  if (typeof doc.version !== "string" || !VERSION.test(doc.version)) {
    return { ok: false, message: `${MANIFEST}: version must be a semantic version` };
  }
  const list = (key: string): unknown[] | undefined => {
    const v = doc[key];
    return v === undefined ? [] : Array.isArray(v) ? v : undefined;
  };
  const rawSkills = list("skills");
  const rawPrompts = list("prompts");
  const rawMcp = list("mcp");
  if (!rawSkills || !rawPrompts || !rawMcp) {
    return { ok: false, message: `${MANIFEST}: skills, prompts and mcp must be lists` };
  }
  if (rawSkills.length > MAX_BUNDLE_SKILLS || rawMcp.length > MAX_BUNDLE_MCP) {
    return {
      ok: false,
      message: `${MANIFEST} names more than ${MAX_BUNDLE_SKILLS} skills or ${MAX_BUNDLE_MCP} MCP servers`,
    };
  }
  const skills: SkillRefInManifest[] = [];
  const names = new Set<string>();
  for (const ref of rawSkills) {
    const pin = parseSkillPin(ref);
    if (!pin) {
      return {
        ok: false,
        message: `${MANIFEST}: skill ${JSON.stringify(ref)} isn't '<namespace>/<name>@<version>'`,
      };
    }
    if (names.has(nameOf(pin.id))) {
      return { ok: false, message: `${MANIFEST}: two skills are named ${nameOf(pin.id)}` };
    }
    names.add(nameOf(pin.id));
    skills.push(pin);
  }
  const prompts: string[] = [];
  for (const path of rawPrompts) {
    if (typeof path !== "string" || !safeRelative(path) || path === MANIFEST) {
      return {
        ok: false,
        message: `${MANIFEST}: prompt ${JSON.stringify(path)} isn't a file path`,
      };
    }
    const prompt = files.find((f) => f.path === path);
    if (!prompt) return { ok: false, message: `${MANIFEST}: prompt ${path} isn't in the bundle` };
    if (asText(prompt.content) === undefined) {
      return { ok: false, message: `${MANIFEST}: prompt ${path} isn't UTF-8 text` };
    }
    prompts.push(path);
  }
  const mcp: BundleMcpServer[] = [];
  for (const entry of rawMcp) {
    const e = (typeof entry === "object" && entry !== null ? entry : {}) as Record<string, unknown>;
    const url = gatewayUrl(e.url);
    if (
      Object.keys(e).some((k) => k !== "server" && k !== "url") ||
      typeof e.server !== "string" ||
      !SERVER.test(e.server) ||
      url === undefined
    ) {
      return {
        ok: false,
        message: `${MANIFEST}: each mcp entry is { server, url }, with a credential-free https gateway URL`,
      };
    }
    if (mcp.some((m) => m.server === e.server)) {
      return { ok: false, message: `${MANIFEST}: mcp server ${e.server} is listed twice` };
    }
    mcp.push({ server: e.server, url });
  }
  return {
    ok: true,
    value: {
      agent: doc.agent,
      version: doc.version,
      ...(typeof doc.description === "string" ? { description: doc.description } : {}),
      skills,
      prompts,
      mcp,
    },
  };
}
