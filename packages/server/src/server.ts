/** Puts the API app on a loopback socket. */
import { type AppOptions, createApp } from "./app.ts";
import type { Serve } from "./serve.ts";

export interface StartOptions extends Omit<AppOptions, "port"> {
  serve: Serve;
  /** Default 127.0.0.1. The Host check only admits loopback names, so keep it on loopback. */
  hostname?: "127.0.0.1" | "localhost";
  /** 0 picks a free port. */
  port: number;
}

export interface RunningServer {
  url: string;
  port: number;
  /** Open SSE streams. */
  streams(): number;
  /** Ends SSE streams, then closes the socket. Safe to call twice. */
  close(): Promise<void>;
}

export async function startServer(options: StartOptions): Promise<RunningServer> {
  const hostname = options.hostname ?? "127.0.0.1";
  let port = options.port;
  const { serve, hostname: _h, port: _p, ...rest } = options;
  const api = createApp({ ...rest, port: () => port });
  const listening = await serve({ fetch: api.fetch, hostname, port: options.port });
  port = listening.port;
  let closing: Promise<void> | undefined;
  return {
    url: `http://${hostname}:${port}`,
    port,
    streams: api.streams,
    close() {
      closing ??= (async () => {
        api.closeStreams();
        await listening.close();
      })();
      return closing;
    },
  };
}
