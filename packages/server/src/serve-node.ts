/** Serve on node:http through @hono/node-server. Node's twin of serve-bun.ts. */
import type { AddressInfo } from "node:net";
import { createAdaptorServer } from "@hono/node-server";
import { PortInUseError, type Serve } from "./serve.ts";

export const serveNode: Serve = ({ fetch, hostname, port }) =>
  new Promise((resolve, reject) => {
    // Leave the global Request/Response alone: other code in the process (tests, Bun.serve) uses them.
    const server = createAdaptorServer({ fetch, hostname, port, overrideGlobalObjects: false });
    const http = server as import("node:http").Server;
    const onError = (error: NodeJS.ErrnoException) => {
      reject(error.code === "EADDRINUSE" ? new PortInUseError(hostname, port) : error);
    };
    http.once("error", onError);
    http.listen(port, hostname, () => {
      http.off("error", onError);
      const address = http.address() as AddressInfo;
      resolve({
        hostname,
        port: address.port,
        close: () =>
          new Promise<void>((done) => {
            // Connections whose response just ended become idle a moment later; keep closing
            // idle ones until the server is closed, and cut anything still open after 1 s.
            const idle = setInterval(() => http.closeIdleConnections(), 20);
            const cut = setTimeout(() => http.closeAllConnections(), 1000);
            http.close(() => {
              clearInterval(idle);
              clearTimeout(cut);
              done();
            });
            http.closeIdleConnections();
          }),
      });
    });
  });
