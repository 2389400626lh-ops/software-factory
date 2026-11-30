import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
export const credentials = async () => ({
  accessKeyId: "test-access",
  secretAccessKey: "test-secret",
  sessionToken: "test-session",
});
export async function fixture(
  handler: (req: IncomingMessage, res: ServerResponse, body: Buffer) => void,
) {
  let failure: unknown;
  const server = createServer(async (req, res) => {
    try {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      handler(req, res, Buffer.concat(chunks));
    } catch (error) {
      failure = error;
      res.writeHead(500).end();
    }
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Missing test port");
  return {
    endpoint: `http://127.0.0.1:${address.port}`,
    async close() {
      server.closeAllConnections();
      await new Promise<void>((done) => server.close(() => done()));
      if (failure) throw failure;
    },
  };
}
