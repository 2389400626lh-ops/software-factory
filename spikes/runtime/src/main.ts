// Node entry (run directly via type stripping): node src/main.ts [--selftest | --serve <port>]
import { serve } from "@hono/node-server";
import { createApp } from "./app.ts";
import { selfTest } from "./selftest.ts";
import { openSqlite } from "./sqlite.node.ts";

const args = process.argv.slice(2);
if (args[0] === "--serve") {
  serve({
    fetch: createApp(openSqlite, "node").fetch,
    hostname: args[2] ?? "127.0.0.1",
    port: Number(args[1] ?? 59100),
  });
  console.log("listening");
} else {
  const r = await selfTest(openSqlite, `node ${process.version}`);
  console.log(
    JSON.stringify(
      {
        ...r,
        rssMb: Math.round(process.memoryUsage().rss / 1048576),
        msSinceStart: Math.round(performance.now()),
      },
      null,
      2,
    ),
  );
  process.exit(r.pass ? 0 : 1);
}
