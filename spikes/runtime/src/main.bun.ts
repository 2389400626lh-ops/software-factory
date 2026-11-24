// Bun entry (also the `bun build --compile` entry): [--selftest | --serve <port>]
import { createApp } from "./app.ts";
import { selfTest } from "./selftest.ts";
import { openSqlite } from "./sqlite.bun.ts";

const args = process.argv.slice(2);
if (args[0] === "--serve") {
  const server = Bun.serve({
    fetch: createApp(openSqlite, "bun").fetch,
    hostname: args[2] ?? "127.0.0.1",
    port: Number(args[1] ?? 59100),
  });
  console.log(`listening ${server.port}`);
} else {
  const r = await selfTest(openSqlite, `bun ${Bun.version}`);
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
