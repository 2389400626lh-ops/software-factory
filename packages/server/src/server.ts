/** Puts the API app on a loopback socket. */
import { type AppOptions, createApp } from "./app.ts";
import { ownerListener, tailnetListener } from "./listeners.ts";
import type { Serve } from "./serve.ts";

export interface StartOptions extends Omit<AppOptions, "port"> {
  serve: Serve;
  ownerSocket?: string;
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
  if (options.team?.replica && options.team.tailnet)
    throw new Error("replicas cannot expose a tailnet browser listener");
  const api = createApp({ ...rest, port: () => port });
  const listening = await serve({ fetch: api.fetch, hostname, port: options.port });
  port = listening.port;
  const listeners: { close(): Promise<void> }[] = [listening];
  try {
    if (options.ownerSocket)
      listeners.push(await ownerListener(options.ownerSocket, api.fetchOn("owner_socket")));
    if (options.team?.tailnet)
      listeners.push(await tailnetListener(options.team.tailnet, api.fetchOn("tailnet")));
  } catch (error) {
    api.closeStreams();
    await Promise.allSettled(listeners.map((listener) => listener.close()));
    throw error;
  }
  let closing: Promise<void> | undefined;
  return {
    url: `http://${hostname}:${port}`,
    port,
    streams: api.streams,
    close() {
      closing ??= (async () => {
        api.closeStreams();
        await Promise.all(listeners.map((listener) => listener.close()));
      })();
      return closing;
    },
  };
}
