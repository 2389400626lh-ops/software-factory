/**
 * A minimal model-key proxy, the §5.6 pattern in miniature: the harness in the
 * box gets `ANTHROPIC_BASE_URL` / a Codex model provider pointing here and the
 * placeholder key; this process, outside the box, swaps in the real key and
 * forwards. Responses (including SSE streams) are piped back unchanged.
 *
 *   node model-proxy.ts --self-test     # offline check, no network beyond 127.0.0.1
 *   node model-proxy.ts --upstream https://api.anthropic.com --header x-api-key --key-env ANTHROPIC_API_KEY
 *
 * Only for the Phase 1 live check. The real egress proxy belongs to P0-08 and
 * Phase 1. Binds 127.0.0.1 in P0-03's port range (55500–55599).
 */

import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { MODEL_PROXY_PLACEHOLDER_KEY } from "@agentrail/harness";

export interface ProxyOptions {
  readonly upstream: string;
  /** Header that carries the key upstream: `x-api-key` (Anthropic) or `authorization` (OpenAI, Bearer). */
  readonly header: "x-api-key" | "authorization";
  readonly key: string;
  readonly port: number;
}

/** Headers the box may not set or learn about. */
const STRIPPED = new Set(["host", "x-api-key", "authorization", "content-length", "connection"]);

export function startModelProxy(
  options: ProxyOptions,
): Promise<{ server: Server; requests: () => number }> {
  let count = 0;
  const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    count += 1;
    const headers = new Headers();
    for (const [name, value] of Object.entries(req.headers)) {
      if (STRIPPED.has(name) || value === undefined) continue;
      headers.set(name, Array.isArray(value) ? value.join(", ") : value);
    }
    const presented =
      req.headers["x-api-key"] ?? req.headers.authorization?.replace(/^Bearer /, "");
    if (presented !== MODEL_PROXY_PLACEHOLDER_KEY) {
      res.writeHead(401, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "the box must present the placeholder key" }));
      return;
    }
    headers.set(
      options.header,
      options.header === "authorization" ? `Bearer ${options.key}` : options.key,
    );
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    try {
      const upstream = await fetch(new URL(req.url ?? "/", options.upstream), {
        method: req.method ?? "GET",
        headers,
        ...(chunks.length > 0 ? { body: Buffer.concat(chunks) } : {}),
      });
      const out: Record<string, string> = {};
      upstream.headers.forEach((value, name) => {
        if (name !== "content-encoding" && name !== "content-length") out[name] = value;
      });
      res.writeHead(upstream.status, out);
      if (upstream.body) {
        for await (const chunk of upstream.body as unknown as AsyncIterable<Uint8Array>)
          res.write(chunk);
      }
      res.end();
    } catch {
      res.writeHead(502, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "upstream unreachable" }));
    }
  });
  return new Promise((resolve) => {
    server.listen(options.port, "127.0.0.1", () => resolve({ server, requests: () => count }));
  });
}

async function selfTest(): Promise<void> {
  const fakeKey = "test-token-upstream-only";
  let seenKey: string | undefined;
  const upstream = createServer((req, res) => {
    seenKey = req.headers["x-api-key"] as string | undefined;
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write("event: message_start\ndata: {}\n\n");
    setTimeout(() => res.end("event: message_stop\ndata: {}\n\n"), 20);
  });
  await new Promise<void>((r) => upstream.listen(55501, "127.0.0.1", () => r()));
  const { server } = await startModelProxy({
    upstream: "http://127.0.0.1:55501",
    header: "x-api-key",
    key: fakeKey,
    port: 55500,
  });
  const ok = await fetch("http://127.0.0.1:55500/v1/messages", {
    method: "POST",
    headers: { "x-api-key": MODEL_PROXY_PLACEHOLDER_KEY, "content-type": "application/json" },
    body: "{}",
  });
  const body = await ok.text();
  const refused = await fetch("http://127.0.0.1:55500/v1/messages", {
    method: "POST",
    headers: { "x-api-key": "a-raw-key-in-the-box" },
    body: "{}",
  });
  server.close();
  upstream.close();
  const checks = {
    "upstream got the real key, not the placeholder": seenKey === fakeKey,
    "stream passed through": ok.status === 200 && body.includes("message_stop"),
    "a box presenting any other key is refused": refused.status === 401,
  };
  for (const [name, pass] of Object.entries(checks))
    console.log(`${pass ? "pass" : "FAIL"}  ${name}`);
  if (Object.values(checks).some((v) => !v)) process.exit(1);
}

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(name);
  return i === -1 ? undefined : process.argv[i + 1];
}

const isMain = process.argv[1]?.endsWith("model-proxy.ts") ?? false;
if (isMain && process.argv.includes("--self-test")) {
  await selfTest();
} else if (isMain) {
  const keyEnv = arg("--key-env") ?? "ANTHROPIC_API_KEY";
  const key = process.env[keyEnv];
  if (!key) {
    console.error(`set ${keyEnv} in this (host) process; it never reaches the box`);
    process.exit(64);
  }
  const header = arg("--header") === "authorization" ? "authorization" : "x-api-key";
  const port = Number(arg("--port") ?? 55500);
  await startModelProxy({
    upstream: arg("--upstream") ?? "https://api.anthropic.com",
    header,
    key,
    port,
  });
  console.log(
    `model proxy on http://127.0.0.1:${port} → ${arg("--upstream") ?? "https://api.anthropic.com"}`,
  );
}
