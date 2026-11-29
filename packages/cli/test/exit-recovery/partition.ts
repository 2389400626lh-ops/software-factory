import { type ClientRequest, createServer, request } from "node:http";
import { WORKER_ROUTES } from "@agentrail/sync";

/** A worker-only Unix link. A cut drops open requests and refuses new ones until restored. */
export async function workerLink(
  socket: string,
  coordinator: string,
  options: { holdReports?: boolean } = {},
) {
  let online = true;
  const heldReport = Promise.withResolvers<void>();
  const requests = new Set<ClientRequest>();
  const reportRefusals: string[] = [];
  const server = createServer((client, answer) => {
    if (!online) {
      client.destroy();
      return;
    }
    if (options.holdReports && client.url === WORKER_ROUTES.report) {
      client.resume();
      heldReport.resolve();
      return;
    }
    const upstream = request(
      {
        socketPath: coordinator,
        method: client.method,
        path: client.url,
        headers: client.headers,
        agent: false,
      },
      (response) => {
        answer.writeHead(response.statusCode ?? 500, response.headers);
        if (client.url === WORKER_ROUTES.report) {
          const chunks: Buffer[] = [];
          response.on("data", (chunk: Buffer) => chunks.push(chunk));
          response.on("end", () => {
            const result = JSON.parse(Buffer.concat(chunks).toString());
            if (result.ok === false) reportRefusals.push(result.error.code);
          });
        }
        response.on("error", () => answer.destroy());
        response.pipe(answer);
      },
    );
    requests.add(upstream);
    upstream.on("error", () => answer.destroy());
    upstream.on("close", () => requests.delete(upstream));
    answer.on("close", () => upstream.destroy());
    client.pipe(upstream);
  });
  await new Promise<void>((resolve, reject) =>
    server.once("error", reject).listen(socket, resolve),
  );
  function cut() {
    online = false;
    for (const request of requests) request.destroy();
    server.closeAllConnections();
  }
  return {
    cut,
    heldReport: heldReport.promise,
    reportRefusals,
    restore: () => {
      online = true;
    },
    async close() {
      cut();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
