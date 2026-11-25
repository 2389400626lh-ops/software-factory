/**
 * Serves a built web app directory: content types, long caching for hashed assets, and an SPA
 * fallback to index.html. The file system is reached only through `node:fs/promises` and
 * `node:path`, which Bun and Node both provide.
 */
import { readFile, stat } from "node:fs/promises";
import { extname, join, normalize, sep } from "node:path";

const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".map": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".avif": "image/avif",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".otf": "font/otf",
  ".txt": "text/plain; charset=utf-8",
  ".webmanifest": "application/manifest+json",
  ".wasm": "application/wasm",
};

/** Vite names hashed assets `name-<hash>.ext` under assets/. */
const HASHED = /^\/assets\/.+-[A-Za-z0-9_-]{8,}\.[a-z0-9]+$/;

export function contentType(path: string) {
  return TYPES[extname(path).toLowerCase()] ?? "application/octet-stream";
}

export interface StaticResult {
  status: number;
  headers: Record<string, string>;
  body: Uint8Array | null;
}

async function file(path: string): Promise<Uint8Array | undefined> {
  try {
    const info = await stat(path);
    if (!info.isFile()) return undefined;
    return new Uint8Array(await readFile(path));
  } catch {
    return undefined;
  }
}

/**
 * Resolves `pathname` inside `root`. Undefined for anything that escapes the root or is not a
 * plain path (encoded separators, NUL bytes, dot segments).
 */
export function resolveInside(root: string, pathname: string): string | undefined {
  let decoded: string;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    return undefined;
  }
  if (decoded.includes("\0") || decoded.includes("\\")) return undefined;
  const segments = decoded.split("/");
  if (segments.some((s) => s === ".." || s === ".")) return undefined;
  const full = normalize(join(root, decoded));
  const base = normalize(root.endsWith(sep) ? root : root + sep);
  return full === normalize(root) || full.startsWith(base) ? full : undefined;
}

/**
 * Serves `pathname` from `root`. Unknown paths without an extension (client routes) get
 * index.html; unknown files with an extension get a 404.
 */
export async function serveStatic(root: string, pathname: string): Promise<StaticResult> {
  const notFound: StaticResult = {
    status: 404,
    headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-cache" },
    body: new TextEncoder().encode("Not found\n"),
  };
  const path = resolveInside(root, pathname === "/" ? "/index.html" : pathname);
  if (path === undefined) return notFound;
  const body = await file(path);
  if (body) {
    return {
      status: 200,
      headers: {
        "content-type": contentType(path),
        "content-length": String(body.byteLength),
        "cache-control": HASHED.test(pathname) ? "public, max-age=31536000, immutable" : "no-cache",
      },
      body,
    };
  }
  const last = pathname.split("/").at(-1) ?? "";
  if (last.includes(".") || pathname.startsWith("/assets/")) return notFound;
  const index = await file(join(root, "index.html"));
  if (!index) return notFound;
  return {
    status: 200,
    headers: {
      "content-type": TYPES[".html"] as string,
      "content-length": String(index.byteLength),
      "cache-control": "no-cache",
    },
    body: index,
  };
}

/** The page shown when no built web app is available. */
export function notBuiltPage(webDir: string | undefined) {
  const where = webDir ? `<code>${escapeHtml(webDir)}</code> has no index.html.` : "";
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>Factory: web app not built</title></head>
<body>
<h1>The web app is not built</h1>
<p>The API is running at <code>/api/v0</code>. ${where}</p>
<p>Build the web app from the repository root with <code>bun run web:build</code>, then restart
<code>factory up</code> (or pass <code>--web-dir</code>).</p>
</body></html>
`;
}

function escapeHtml(text: string) {
  return text.replace(
    /[&<>"']/g,
    (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c] as string,
  );
}
