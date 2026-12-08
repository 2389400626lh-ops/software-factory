import { lstat } from "node:fs/promises";
import { request } from "node:http";
import { dirname } from "node:path";
import { Readable } from "node:stream";

export type Transport = (url: URL, init: RequestInit) => Promise<Response>;

/** Streaming HTTP on the CLI's private socket. The HTTP origin there is localhost. */
export function ownerTransport(socketPath: string): Transport {
  return async (url, init) => {
    const dir = await lstat(dirname(socketPath));
    if (!dir.isDirectory() || dir.uid !== process.getuid?.() || (dir.mode & 0o777) !== 0o700)
      throw new Error("Expected an owned 0700 owner socket directory");
    const stat = await lstat(socketPath);
    if (!stat.isSocket() || stat.uid !== process.getuid?.() || (stat.mode & 0o777) !== 0o600)
      throw new Error("Expected an owned 0600 owner socket");
    const headers = new Headers(init.headers);
    headers.set("host", "localhost");
    headers.set("origin", "http://localhost");
    return new Promise((resolve, reject) => {
      const req = request(
        {
          socketPath,
          path: url.pathname + url.search,
          method: init.method ?? "GET",
          headers: Object.fromEntries(headers),
          signal: init.signal ?? undefined,
          agent: false,
        },
        (res) => {
          const headers = new Headers();
          for (const [name, value] of Object.entries(res.headers)) {
            if (typeof value === "string") headers.set(name, value);
            else for (const entry of value ?? []) headers.append(name, entry);
          }
          const status = res.statusCode ?? 500;
          if ([204, 205, 304].includes(status) || init.method === "HEAD") {
            res.resume();
            resolve(new Response(null, { status, headers }));
          } else {
            resolve(
              new Response(Readable.toWeb(res) as unknown as ReadableStream<Uint8Array>, {
                status,
                headers,
              }),
            );
          }
        },
      );
      req.once("error", reject);
      req.end(typeof init.body === "string" ? init.body : undefined);
    });
  };
}

/** A login URL is bearer proof. Never include the answer or a parsing error in diagnostics. */
export async function ownerLoginUrl(origin: string, transport: Transport): Promise<string> {
  const response = await transport(new URL("/api/v0/login/code", origin), {
    method: "POST",
    signal: AbortSignal.timeout(15_000),
    headers: { "content-type": "application/json" },
    body: "{}",
  });
  try {
    if (response.ok) {
      const { code, url, expiresAt } = (await response.json()) as Record<string, unknown>;
      const expected = new URL("/login", origin);
      if (
        expected.hostname === "127.0.0.1" &&
        expected.protocol === "http:" &&
        typeof code === "string" &&
        /^[A-Za-z0-9_-]+$/.test(code) &&
        typeof expiresAt === "string" &&
        Date.parse(expiresAt) > Date.now()
      ) {
        expected.searchParams.set("code", code);
        if (url === expected.href) return expected.href;
      }
    } else await response.body?.cancel();
  } catch {
    /* The response may contain a credential. */
  }
  throw new Error("Owner login unavailable. Check the state directory and local engine URL.");
}
