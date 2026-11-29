import { createServer, type IncomingHttpHeaders } from "node:http";
import type { AddressInfo } from "node:net";

type Call = { path: string; headers: IncomingHttpHeaders; body: Buffer };
type Answer = { effect?: string | undefined; answer: Response };

/** Each receiver's state outlives coordinator restarts, as a provider's own state would. */
export async function receiver(apply: (call: Call) => Answer | Promise<Answer>) {
  const held = new Map<string, ReturnType<typeof gate>>();
  const history = new Map<string, Call[]>();
  const unexpected: unknown[] = [];
  function gate() {
    return { committed: Promise.withResolvers<void>(), drop: Promise.withResolvers<void>() };
  }
  const server = createServer(async (req, res) => {
    try {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk);
      const call = {
        path: new URL(req.url ?? "/", "http://localhost").pathname,
        headers: req.headers,
        body: Buffer.concat(chunks),
      };
      const { effect, answer } = await apply(call);
      if (effect) {
        const commits = history.get(effect) ?? [];
        history.set(effect, [...commits, call]);
        const fault = held.get(effect);
        if (fault) {
          held.delete(effect);
          fault.committed.resolve();
          await fault.drop.promise;
          res.destroy();
          return;
        }
      }
      res.writeHead(answer.status, Object.fromEntries(answer.headers.entries()));
      res.end(Buffer.from(await answer.arrayBuffer()));
    } catch (error) {
      unexpected.push(error);
      res.writeHead(500).end();
    }
  });
  await new Promise<void>((resolve, reject) =>
    server.once("error", reject).listen(0, "127.0.0.1", resolve),
  );
  return {
    origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    count: (effect: string) => history.get(effect)?.length ?? 0,
    commits: (effect: string) => history.get(effect) ?? [],
    hold(effect: string) {
      const fault = gate();
      held.set(effect, fault);
      return { committed: fault.committed.promise, drop: () => fault.drop.resolve() };
    },
    async close() {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      if (unexpected.length) throw new AggregateError(unexpected, "Unexpected provider calls");
    },
  };
}
