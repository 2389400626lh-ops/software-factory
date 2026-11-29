import { isIP } from "node:net";
import { resolve } from "node:path";
import { memoryRelayStore, serveRelay, sqliteRelayStore } from "@agentrail/relay";
import { PortInUseError, type Serve, type ServeOptions } from "@agentrail/server";
import type { SqliteOpen } from "@agentrail/store";
import type { RelayArgs } from "./relay-args.ts";

export interface RelayRuntime {
  cwd: string;
  env: Record<string, string | undefined>;
  serve: Serve;
  sqlite: () => Promise<SqliteOpen>;
  out: (line: string) => void;
  err: (line: string) => void;
  stop: Promise<string>;
}

export async function relay(args: RelayArgs, rt: RelayRuntime): Promise<number> {
  const accountToken = rt.env[args.tokenEnv]?.trim();
  if (!accountToken || accountToken.length < 16) {
    rt.err(
      `factory relay serve: set ${args.tokenEnv} to a registration token of at least 16 characters\n`,
    );
    return 1;
  }

  let persistent: ReturnType<typeof sqliteRelayStore> | undefined;
  let closeListener: (() => Promise<void>) | undefined;
  let failure = "cannot open the SQLite relay database (--db)";
  let code = 0;
  try {
    if (args.database.kind === "sqlite") {
      persistent = sqliteRelayStore(await rt.sqlite(), resolve(rt.cwd, args.database.path));
    }
    const store = persistent ?? memoryRelayStore();
    failure = `cannot listen on ${args.host} port ${args.port}`;
    // Bind once to learn the actual port before the relay constructs its registration URLs.
    let handle: ServeOptions["fetch"] | undefined;
    const listening = await rt.serve({
      hostname: args.host,
      port: args.port,
      fetch: (request) => handle?.(request) ?? new Response(null, { status: 503 }),
    });
    closeListener = () => listening.close();
    const host = listening.hostname;
    const url = `http://${isIP(host) === 6 ? `[${host}]` : host}:${listening.port}`;
    failure = "cannot initialize the relay";
    const server = await serveRelay({
      store,
      accountToken,
      publicOrigin: args.publicOrigin ?? url,
      hostname: args.host,
      port: listening.port,
      serve: async ({ fetch }) => {
        handle = fetch;
        return listening;
      },
    });
    closeListener = () => server.close();
    if (args.readyJson) {
      rt.out(`${JSON.stringify({ ready: true, url, host, port: server.port })}\n`);
    } else {
      rt.out(`factory relay serve: listening on ${url}\nPress Ctrl+C to stop.\n`);
    }
    failure = "cannot shut down the relay cleanly";
    await rt.stop;
  } catch (error) {
    rt.err(`factory relay serve: ${error instanceof PortInUseError ? error.message : failure}\n`);
    code = 1;
  } finally {
    try {
      try {
        await closeListener?.();
      } finally {
        persistent?.close();
      }
    } catch {
      rt.err("factory relay serve: cannot shut down the relay cleanly\n");
      code = 1;
    }
  }
  return code;
}
