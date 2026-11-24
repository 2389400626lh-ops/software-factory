// A stand-in for a factory worker's TypeScript HTTP server. factory-net
// exposes it on the tailnet; for each request it asks its own node, over the
// Unix socket, who is calling.
//
//   bun spikes/net/worker-server.ts --name worker-1 --port 58010 --socket <path>
import { createServer } from "node:http";
import { parseArgs } from "node:util";
import { callerAddress, createNetClient } from "../../packages/net/src/index.ts";

const { values } = parseArgs({
  options: {
    name: { type: "string" },
    port: { type: "string" },
    socket: { type: "string" },
  },
});
if (!values.name || !values.port || !values.socket) {
  console.error(
    "usage: worker-server.ts --name <name> --port <port> --socket <factory-net socket>",
  );
  process.exit(2);
}
const name = values.name;
const net = createNetClient({ socketPath: values.socket, timeoutMs: 5000 });

const server = createServer(async (req, res) => {
  const send = (status: number, body: unknown) => {
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(body));
  };
  const caller = callerAddress(req.headers);
  if (!caller) {
    // Not forwarded by factory-net: refuse rather than guess who this is.
    send(401, { error: "request did not come over the tailnet" });
    return;
  }
  const who = await net.whois(caller);
  if (!who.ok) {
    send(502, { error: `whois failed: ${who.error.code}: ${who.error.message}` });
    return;
  }
  if (req.url === "/whoami") {
    send(200, { servedBy: name, callerAddr: caller, caller: who.value });
    return;
  }
  send(404, { error: `no route ${req.url}` });
});

server.listen(Number(values.port), "127.0.0.1", () => {
  console.error(`${name}: listening on 127.0.0.1:${values.port}`);
});
for (const sig of ["SIGINT", "SIGTERM"] as const) {
  process.on(sig, () => server.close(() => process.exit(0)));
}
