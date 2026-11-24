#!/usr/bin/env bun
import { serveBun } from "@agentrail/server/serve-bun";
import { serveNode } from "@agentrail/server/serve-node";
import { openSqlite } from "@agentrail/store";
import { parseArgs } from "./args.ts";
import { run } from "./main.ts";
import { checkoutWebDir, up } from "./up.ts";

const argv = process.argv.slice(2);
const parsed = parseArgs(argv);
if (parsed.command === "up") {
  // The entry point picks the runtime's socket server (ADR-0007). Both modules load on either
  // runtime; only the chosen one runs.
  const stop = new Promise<string>((resolve) => {
    const on = (signal: NodeJS.Signals) => {
      process.once(signal, () => {
        resolve(signal);
        // A second signal while shutting down exits at once.
        process.once(signal, () => process.exit(130));
      });
    };
    on("SIGINT");
    on("SIGTERM");
  });
  process.exitCode = await up(parsed.args, {
    serve: process.versions.bun ? serveBun : serveNode,
    openStore: openSqlite,
    cwd: process.cwd(),
    out: (text) => process.stdout.write(text),
    err: (text) => process.stderr.write(text),
    stop,
    defaultWebDir: checkoutWebDir(),
  });
} else {
  const outcome = run(argv, { cwd: process.cwd() });
  if (outcome.stdout) process.stdout.write(outcome.stdout);
  if (outcome.stderr) process.stderr.write(outcome.stderr);
  process.exitCode = outcome.code;
}
