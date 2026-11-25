/**
 * Starts the local event store, coordinator, web app and optional verification poller.
 * bin.ts supplies the runtime's HTTP server and SQLite driver.
 */
import { existsSync, mkdirSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import type { Principal } from "@agentrail/contracts";
import {
  type CoreSource,
  coreSource,
  demoData,
  PortInUseError,
  type RunningServer,
  type Serve,
  startServer,
} from "@agentrail/server";
import type { EventStore } from "@agentrail/store";
import { VERSION } from "./main.ts";
import type { UpArgs } from "./up-args.ts";

import { prepareVerify, type VerifyRuntime } from "./up-verify.ts";

export interface UpRuntime {
  verification?: VerifyRuntime;
  serve: Serve;
  /** Opens (or creates) a SQLite event store; ":memory:" for a throwaway one. */
  openStore: (path: string) => Promise<EventStore>;
  cwd: string;
  out: (text: string) => void;
  err: (text: string) => void;
  /** Resolves with a signal name when the process should stop. */
  stop: Promise<string>;
  /** The web app directory to use when --web-dir is not given. */
  defaultWebDir?: string | undefined;
  /** Who the local owner is (default: the OS user name). */
  owner?: Principal;
  /** Gap between the demo's live events (default 4 s). */
  demoLiveMs?: number;
  now?: () => number;
}

export interface UpStarted {
  url: string;
  port: number;
  storePath: string;
  webDir: string | undefined;
  source: CoreSource;
  server: RunningServer;
  /** Resolves when every demo live event has been appended. */
  demoDone: Promise<void>;
  close(): Promise<void>;
}

/** The web app of this checkout: <repo>/apps/web/dist, next to packages/cli. */
export function checkoutWebDir(): string {
  return resolve(import.meta.dirname, "..", "..", "..", "apps", "web", "dist");
}

/** .factory-local/ beside the nearest .factory/ at or above `cwd`, else in `cwd`. */
export function defaultStateDir(cwd: string): string {
  let dir = resolve(cwd);
  while (true) {
    if (isDir(join(dir, ".factory"))) return join(dir, ".factory-local");
    const parent = dirname(dir);
    if (parent === dir) return join(resolve(cwd), ".factory-local");
    dir = parent;
  }
}

function isDir(path: string) {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

function ownerFromOs(): Principal {
  let name = "owner";
  try {
    const os = process.env.USER ?? process.env.USERNAME;
    if (os && /^[A-Za-z0-9][A-Za-z0-9_.-]{0,62}$/.test(os)) name = os;
  } catch {}
  return { kind: "user", id: name, displayName: name };
}

/** Creates the state directory, private and ignored by git. */
function prepareStateDir(dir: string) {
  const fresh = !existsSync(dir);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const ignore = join(dir, ".gitignore");
  if (fresh || !existsSync(ignore))
    writeFileSync(ignore, "# Local factory state (event store). Never commit it.\n*\n");
}

/** Starts everything. Errors that the user can fix come back as `{ ok: false }`. */
export async function startUp(
  args: UpArgs,
  rt: UpRuntime,
): Promise<{ ok: true; started: UpStarted } | { ok: false; message: string }> {
  const owner = rt.owner ?? ownerFromOs();
  const now = rt.now ?? Date.now;

  // Web app.
  const candidate = args.webDir ? resolve(rt.cwd, args.webDir) : rt.defaultWebDir;
  const webDir = candidate && existsSync(join(candidate, "index.html")) ? candidate : undefined;
  if (args.webDir && !webDir)
    return { ok: false, message: `--web-dir ${args.webDir}: no index.html there` };

  // Store.
  let storePath = ":memory:";
  if (!args.demo) {
    const dir = args.stateDir ? resolve(rt.cwd, args.stateDir) : defaultStateDir(rt.cwd);
    try {
      prepareStateDir(dir);
    } catch (error) {
      return { ok: false, message: `cannot create the state directory ${dir}: ${String(error)}` };
    }
    storePath = join(dir, "factory.sqlite");
  }
  let store: EventStore;
  try {
    store = await rt.openStore(storePath);
  } catch (error) {
    const text = String((error as Error)?.message ?? error);
    return {
      ok: false,
      message: /locked|busy/i.test(text)
        ? `the event store ${storePath} is in use by another process (is another \`factory up\` running?)`
        : `cannot open the event store ${storePath}: ${text}`,
    };
  }

  let source: CoreSource | undefined;
  let server: RunningServer | undefined;
  let liveTimer: ReturnType<typeof setTimeout> | undefined;
  let verification: Awaited<ReturnType<typeof prepareVerify>> | undefined;
  let stopped = false;
  const cleanup = async () => {
    stopped = true;
    if (liveTimer) clearTimeout(liveTimer);
    await verification?.close();
    await server?.close();
    await source?.close();
    await store.close();
  };

  try {
    source = await coreSource(store, { node: args.demo ? "demo" : "local", owner });
    if (args.verify)
      verification = await prepareVerify(
        args,
        dirname(defaultStateDir(rt.cwd)),
        dirname(storePath),
        source,
        rt.verification ?? {},
        (message) => rt.err(`factory up: ${message}\n`),
      );
    let demoDone = Promise.resolve();
    if (args.demo) {
      const data = demoData(now(), owner);
      await source.append(data.seed.map((fact, i) => ({ ...fact, key: `demo:seed:${i}` })));
      const src = source;
      const gap = rt.demoLiveMs ?? 4000;
      demoDone = new Promise<void>((done) => {
        let i = 0;
        const next = () => {
          if (stopped || i >= data.live.length) return done();
          const fact = data.live[i] as (typeof data.live)[number];
          const key = `demo:live:${i++}`;
          src.append([{ ...fact, key }]).then(
            () => {
              liveTimer = setTimeout(next, gap);
            },
            (error) => {
              rt.err(`factory up: demo event failed: ${String(error)}\n`);
              done();
            },
          );
        };
        liveTimer = setTimeout(next, gap);
      });
    }
    try {
      server = await startServer({
        actions: verification?.actions,
        serve: rt.serve,
        source,
        version: VERSION,
        me: owner,
        port: args.port,
        webDir,
      });
    } catch (error) {
      if (error instanceof PortInUseError) {
        await cleanup();
        return {
          ok: false,
          message: `port ${args.port} on 127.0.0.1 is already in use. Stop whatever is using it, or pass --port <n> (--port 0 picks a free port).`,
        };
      }
      throw error;
    }
    verification?.start();
    const s = server;
    let closing: Promise<void> | undefined;
    return {
      ok: true,
      started: {
        url: s.url,
        port: s.port,
        storePath,
        webDir,
        source,
        server: s,
        demoDone,
        close: () => {
          closing ??= cleanup();
          return closing;
        },
      },
    };
  } catch (error) {
    await cleanup().catch(() => undefined);
    return { ok: false, message: `cannot start: ${String((error as Error)?.message ?? error)}` };
  }
}

/** Runs `factory up` until `rt.stop` resolves. Returns the exit code. */
export async function up(args: UpArgs, rt: UpRuntime): Promise<number> {
  const result = await startUp(args, rt);
  if (!result.ok) {
    rt.err(`factory up: ${result.message}\n`);
    return 1;
  }
  const s = result.started;
  const lines = [
    `factory up: serving ${s.url}`,
    `  store:   ${s.storePath === ":memory:" ? "in memory (demo data; discarded on exit)" : s.storePath}`,
    s.webDir
      ? `  web app: ${s.webDir}`
      : "  web app: not built. Run `bun run web:build` in the repository (or pass --web-dir); the API works without it.",
    "Press Ctrl+C to stop.",
  ];
  rt.out(`${lines.join("\n")}\n`);
  const signal = await rt.stop;
  rt.out(`factory up: ${signal}, shutting down\n`);
  await s.close();
  rt.out("factory up: stopped\n");
  return 0;
}
