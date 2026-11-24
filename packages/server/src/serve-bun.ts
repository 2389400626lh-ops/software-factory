/// <reference types="bun" />
/** Serve on Bun.serve. Bun's twin of serve-node.ts. */
import { PortInUseError, type Serve } from "./serve.ts";

export const serveBun: Serve = async ({ fetch, hostname, port }) => {
  let server: ReturnType<typeof Bun.serve>;
  try {
    // SSE keepalives come every 15 s; Bun's default 10 s idle timeout would cut streams.
    server = Bun.serve({ fetch, hostname, port, idleTimeout: 60 });
  } catch (error) {
    if ((error as { code?: string }).code === "EADDRINUSE")
      throw new PortInUseError(hostname, port);
    throw error;
  }
  return {
    hostname,
    port: server.port as number,
    async close() {
      // Let responses that are ending (closed SSE streams) flush; cut anything left after 1 s.
      const timer = setTimeout(() => void server.stop(true), 1000);
      try {
        await server.stop(false);
      } finally {
        clearTimeout(timer);
      }
    },
  };
};
