import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

export interface Recorded {
  method: string;
  url: string;
  headers: Record<string, string | string[] | undefined>;
  body: string;
}

export interface FakeUpstream {
  url: string;
  requests: Recorded[];
  /** Counts connections the proxy closed before the upstream finished writing. */
  closedEarly: number;
  /** Replace the reply logic for the next requests. */
  respond: (fn: Responder) => void;
  close: () => Promise<void>;
}

export type Responder = (req: Recorded, res: ServerResponse) => void | Promise<void>;

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
  });
}

export function sse(event: string, data: unknown): string {
  return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
}

/** A fake model API that records exactly what it receives, headers included. */
export async function startFakeUpstream(): Promise<FakeUpstream> {
  let responder: Responder = (_req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true, usage: { input_tokens: 10, output_tokens: 5 } }));
  };
  const requests: Recorded[] = [];
  const state = { closedEarly: 0 };
  const server: Server = createServer((req, res) => {
    void (async () => {
      const body = await readBody(req);
      const rec: Recorded = {
        method: req.method ?? "",
        url: req.url ?? "",
        headers: req.headers,
        body,
      };
      requests.push(rec);
      // Bun emits `close` on the socket, not always on the response.
      let counted = false;
      const onClose = (): void => {
        if (!counted && !res.writableFinished) {
          counted = true;
          state.closedEarly += 1;
        }
      };
      res.on("close", onClose);
      res.socket?.on("close", onClose);
      await responder(rec, res);
    })();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const port = (server.address() as AddressInfo).port;
  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    get closedEarly() {
      return state.closedEarly;
    },
    respond: (fn) => {
      responder = fn;
    },
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}
