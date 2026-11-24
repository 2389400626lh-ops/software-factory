import { request } from "node:http";

// HTTP over a Unix socket with node:http, which Bun and Node both support.

export interface RawResponse {
  status: number;
  headers: Record<string, string>;
  body: Uint8Array;
}

export type RawResult =
  | { ok: true; value: RawResponse }
  | { ok: false; error: { code: "unreachable" | "timeout"; message: string } };

export interface RawRequest {
  socketPath: string;
  method: string;
  path: string;
  headers?: Record<string, string>;
  body?: string | Uint8Array;
  timeoutMs: number;
}

export function send(req: RawRequest): Promise<RawResult> {
  return new Promise((resolve) => {
    let settled = false;
    const done = (r: RawResult) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        resolve(r);
      }
    };
    const headers: Record<string, string> = { host: "factory-net", ...req.headers };
    if (req.body !== undefined) {
      headers["content-length"] = String(
        typeof req.body === "string" ? Buffer.byteLength(req.body) : req.body.byteLength,
      );
    }
    const r = request(
      { socketPath: req.socketPath, method: req.method, path: req.path, headers },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("error", (e) =>
          done({ ok: false, error: { code: "unreachable", message: e.message } }),
        );
        res.on("end", () => {
          const flat: Record<string, string> = {};
          for (const [k, v] of Object.entries(res.headers)) {
            if (v !== undefined) flat[k.toLowerCase()] = Array.isArray(v) ? v.join(", ") : v;
          }
          done({
            ok: true,
            value: { status: res.statusCode ?? 0, headers: flat, body: Buffer.concat(chunks) },
          });
        });
      },
    );
    const timer = setTimeout(() => {
      done({
        ok: false,
        error: {
          code: "timeout",
          message: `no answer from ${req.socketPath} within ${req.timeoutMs} ms`,
        },
      });
      r.destroy();
    }, req.timeoutMs);
    r.on("error", (e: NodeJS.ErrnoException) => {
      // Bun and Node word socket errors differently (Bun sets no e.code for
      // a missing socket), so the hint is unconditional.
      const why = e.code ? `${e.code} ${e.message}` : e.message;
      done({
        ok: false,
        error: {
          code: "unreachable",
          message: `${req.socketPath}: ${why} (is factory-net node running?)`,
        },
      });
    });
    if (req.body !== undefined) r.write(req.body);
    r.end();
  });
}
