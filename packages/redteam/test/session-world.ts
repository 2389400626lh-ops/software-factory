/**
 * The Wave 4 red-team world for previews and live sessions (P2-50): a team's coordinator, a real
 * worker runner on another node, and the preview gate that worker publishes through factory-net.
 *
 * Real:
 * - everything `team-world.ts` runs: `factory up --agents --serve-workers` in team mode, the
 *   server's listeners and routes (`runActions`, `runSession`, `runPreviews`), the directory, the
 *   dispatcher behind the sync server's worker routes with its WhoIs authenticator, core's leases;
 * - **the worker**: `createWorkerRunner` (packages/workflow/src/worker.ts) speaking the worker
 *   protocol with `workerClient` over the coordinator's tailnet listener, as `factory worker` does,
 *   with its live session (`worker-session.ts`) and its previews (`attemptPreview`);
 * - **the preview gate**: `wirePreviews` (packages/cli/src/up-previews.ts) in tailnet mode, so the
 *   gate in packages/workflow/src/worker-preview.ts on its 0600 socket, asking the coordinator's
 *   `previewViewer` through the sync route;
 * - **factory-net on the worker**: its test node (go/factory-net/internal/api/testdata/fakenode),
 *   which is the real node API, `expose` and its reverse proxy (`Factory-Net-Remote-Addr`
 *   overwritten), with tailnet ports on loopback. The worker's `NetClient` is the real one.
 *
 * Stand-ins, and only these:
 * - **WhoIs on the worker's node.** fakenode answers every loopback caller as a tagged node (the
 *   one tagged worker). A person's device is a connection this file opens to the tailnet port and
 *   registers by its source address (`127.0.0.1:<its local port>`), which is exactly the address
 *   factory-net puts in `Factory-Net-Remote-Addr`; WhoIs answers that address as the person, and
 *   any other address as factory-net's own node does. So a forged header that factory-net did not
 *   overwrite would name a registered person, and one it did overwrite names a tagged node.
 * - **The coordinator's tailnet** is team-world's `fakeTailnet()`.
 * - **The executor** is the test: it runs no harness and no sandbox. It holds the attempt open,
 *   renews it as the real executor's heartbeat does, opens the preview through the attempt's
 *   `LiveSession` (as the agent stage does once the app answers), takes guidance through
 *   `onGuidance` and reports it through `delivered`, and sends harness events through `onEvent`.
 * - **The sandbox's app** is an HTTP server on a Unix socket in a 0700 directory (what Docker's
 *   relay gives the gate: `unix:<preview dir>/<port>.sock`). It records what reaches it.
 */
import { execFile } from "node:child_process";
import { once } from "node:events";
import { mkdir, rm } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server } from "node:http";
import { connect, type Socket } from "node:net";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { createNetClient, type NetClient, send, type UserWhoIs, type WhoIs } from "@agentrail/net";
import type {
  AgentStageHooks,
  AgentStageOutcome,
  AgentStageRequest,
  LiveGuidance,
  WorkerService,
} from "@agentrail/workflow";
import { wirePreviews } from "../../cli/src/up-previews.ts";
import { createWorkerRunner, type WorkerRunner } from "../../workflow/src/worker.ts";
import { type AttackWorker, POOL, startTeamWorld, type TeamWorld } from "./team-world.ts";

const exec = promisify(execFile);
const repoRoot = resolve(fileURLToPath(new URL(".", import.meta.url)), "../../..");

/** The worker's tailnet host name: fakenode's `--worker`, and team-world's tagged node. */
export const WORKER = "worker-a";
/** Its MagicDNS name, as fakenode's status reports it, and the published preview's host. */
export const WORKER_DNS = `${WORKER}.fake.test`;
export const PREVIEW_PORT = 7400;
/** The app's port inside the sandbox, as a runner would declare it. */
export const APP_PORT = 3000;

export type Recorded = { method: string; url: string; headers: IncomingMessage["headers"] };

/** What a raw HTTP exchange answered: the status, every header line, and the body. */
export type RawAnswer = {
  status: number;
  /** Lower-cased names; a header sent twice appears twice. */
  headers: [string, string][];
  body: string;
  header(name: string): string[];
};

/** One attempt the runner's executor (this file) is holding. */
export type HeldAttempt = {
  request: AgentStageRequest;
  hooks: AgentStageHooks;
  /** Guidance the attempt was handed through `onGuidance`, in order. */
  guidance: LiveGuidance[];
  /** Whether the executor keeps renewing the lease. */
  beating: boolean;
  /** The last renewal's answer. */
  lastBeat: boolean | undefined;
  finish(outcome: AgentStageOutcome): void;
  /** Settles once the executor has returned (the runner then reports or hands back). */
  done: Promise<AgentStageOutcome>;
};

const failed = (message: string): AgentStageOutcome => ({
  kind: "failed",
  error: { code: "redteam", message },
  retryable: false,
  usage: { costUsd: 0 },
});

/** A plain HTTP/1.1 response parser for answers read whole (`Connection: close`). */
function parseAnswer(raw: Buffer): RawAnswer {
  const split = raw.indexOf("\r\n\r\n");
  const head = raw.subarray(0, split === -1 ? raw.length : split).toString("latin1");
  let body = split === -1 ? Buffer.alloc(0) : raw.subarray(split + 4);
  const [statusLine = "", ...lines] = head.split("\r\n");
  const headers: [string, string][] = lines
    .filter((l) => l.includes(":"))
    .map((l) => [
      l.slice(0, l.indexOf(":")).trim().toLowerCase(),
      l.slice(l.indexOf(":") + 1).trim(),
    ]);
  if (headers.some(([n, v]) => n === "transfer-encoding" && v.toLowerCase().includes("chunked"))) {
    const out: Buffer[] = [];
    let at = 0;
    while (at < body.length) {
      const eol = body.indexOf("\r\n", at);
      if (eol === -1) break;
      const size = Number.parseInt(body.subarray(at, eol).toString("latin1"), 16);
      if (!Number.isFinite(size) || size === 0) break;
      out.push(body.subarray(eol + 2, eol + 2 + size));
      at = eol + 2 + size + 2;
    }
    body = Buffer.concat(out);
  }
  return {
    status: Number(statusLine.split(" ")[1] ?? 0),
    headers,
    body: body.toString("utf8"),
    header: (name) => headers.filter(([n]) => n === name).map(([, v]) => v),
  };
}

/** Sends `request` on a fresh socket and reads the whole answer (until the peer closes). */
async function exchange(socket: Socket, request: string, timeoutMs = 15_000): Promise<RawAnswer> {
  const chunks: Buffer[] = [];
  socket.on("data", (c: Buffer) => chunks.push(c));
  const ended = new Promise<void>((done) => {
    socket.once("close", () => done());
    socket.once("error", () => done());
  });
  socket.write(request);
  const timer = setTimeout(() => socket.destroy(), timeoutMs);
  await ended;
  clearTimeout(timer);
  return parseAnswer(Buffer.concat(chunks));
}

export function httpRequestText(
  path: string,
  headers: Record<string, string | string[]>,
  method = "GET",
): string {
  const lines = [`${method} ${path} HTTP/1.1`];
  for (const [name, value] of Object.entries(headers))
    for (const v of Array.isArray(value) ? value : [value]) lines.push(`${name}: ${v}`);
  return `${lines.join("\r\n")}\r\n\r\n`;
}

export async function startSessionWorld(options: { leaseTtlMs?: number } = {}) {
  const world: TeamWorld = await startTeamWorld({
    leaseTtlMs: options.leaseTtlMs ?? 8_000,
    heartbeatMs: 500,
  });
  const closers: (() => Promise<unknown>)[] = [];
  try {
    // ─── factory-net on the worker: fakenode, the real API, expose and reverse proxy ──────────
    const fakenode = join(world.dir, "fakenode");
    await exec("go", ["build", "-p", "2", "-o", fakenode, "./internal/api/testdata/fakenode"], {
      cwd: join(repoRoot, "go", "factory-net"),
      timeout: 600_000,
    });
    const netSocket = join(world.dir, "wn.sock");
    const node = execFile(fakenode, [
      "--socket",
      netSocket,
      "--state-dir",
      join(world.dir, "wn-state"),
      "--worker",
      WORKER,
      "--pools",
      POOL,
      "--coordinator",
      "mini",
    ]);
    closers.push(async () => node.kill("SIGKILL"));
    const real = createNetClient({ socketPath: netSocket, timeoutMs: 10_000 });
    for (let i = 0; ; i++) {
      const status = await real.status();
      if (status.ok && status.value.backendState === "Running") break;
      if (i > 300) throw new Error("fakenode never came up");
      await new Promise((r) => setTimeout(r, 100));
    }

    /** People's devices, by the source address factory-net reports for their connection. */
    const people = new Map<string, UserWhoIs>();
    const whoisAsked: string[] = [];
    const net: Pick<NetClient, "whois" | "expose" | "unexpose" | "status"> = {
      async whois(addr) {
        whoisAsked.push(addr);
        const person = people.get(addr);
        if (person) return { ok: true, value: person };
        return real.whois(addr);
      },
      expose: (request) => real.expose(request),
      unexpose: (port, owner) => real.unexpose(port, owner),
      status: () => real.status(),
    };
    const previews = wirePreviews({
      mode: "tailnet",
      net,
      node: WORKER,
      configDir: world.dir,
    });
    if (!previews) throw new Error("wirePreviews gave no publisher in tailnet mode");

    /** The tailnet listener fakenode opened for `port`, or undefined when nothing is published. */
    async function listener(
      port = PREVIEW_PORT,
    ): Promise<{ host: string; port: number } | undefined> {
      const r = await send({
        socketPath: netSocket,
        method: "GET",
        path: "/fake/listeners",
        timeoutMs: 5_000,
      });
      if (!r.ok) throw new Error(r.error.message);
      const map = JSON.parse(new TextDecoder().decode(r.value.body)) as Record<string, string>;
      const at = map[String(port)];
      if (!at) return undefined;
      const [host = "", p = ""] = at.split(/:(?=\d+$)/);
      return { host, port: Number(p) };
    }
    /** The gate's own 0600 socket, as factory-net's exposure names it. */
    async function gateSocket(port = PREVIEW_PORT): Promise<string> {
      const status = await real.status();
      if (!status.ok) throw new Error(status.error.message);
      const target = status.value.exposed.find((e) => e.port === port)?.target;
      if (!target?.startsWith("unix:")) throw new Error(`nothing exposed on ${port}`);
      return target.slice("unix:".length);
    }

    // ─── The sandbox's app ───────────────────────────────────────────────────────────────────
    const appDir = join(world.dir, "app");
    await mkdir(appDir, { mode: 0o700 });
    const appSocket = join(appDir, `${APP_PORT}.sock`);
    const seen: Recorded[] = [];
    /** Extra response headers per path, set by a test (the app is the agent's). */
    const respond = new Map<string, [string, string][]>();
    const app: Server = createServer((req, res) => {
      seen.push({ method: req.method ?? "", url: req.url ?? "", headers: req.headers });
      const body = `preview app: ${req.url}`;
      const extra = respond.get(new URL(req.url ?? "/", "http://app").pathname) ?? [];
      const lines: [string, string][] = [
        ["content-type", "text/plain"],
        ["content-length", String(Buffer.byteLength(body))],
        ...extra,
      ];
      res.writeHead(200, lines.flat() as unknown as [string, string]);
      res.end(body);
    });
    app.on("upgrade", (req, socket: Socket) => {
      seen.push({ method: req.method ?? "", url: req.url ?? "", headers: req.headers });
      socket.on("error", () => socket.destroy());
      const extra = respond.get(new URL(req.url ?? "/", "http://app").pathname) ?? [];
      socket.write(
        `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n${extra
          .map(([n, v]) => `${n}: ${v}\r\n`)
          .join("")}\r\n`,
      );
      socket.pipe(socket);
    });
    app.listen(appSocket);
    await once(app, "listening");
    closers.push(() => new Promise((r) => app.close(() => r(undefined))));
    const appTarget = new URL(`unix:${appSocket}`);

    // ─── The worker: a real runner, as `factory worker` on worker-a ─────────────────────────
    const attacker: AttackWorker = world.worker(WORKER);
    const held = new Map<string, HeldAttempt>();
    const waiters = new Set<() => void>();
    const errors: unknown[] = [];
    const runner: WorkerRunner = createWorkerRunner({
      service: attacker.service,
      worker: attacker.node,
      hello: {
        protocol: 1,
        version: "redteam",
        pools: [POOL],
        providers: ["docker"],
        harnesses: ["claude-code"],
        capacity: { agents: 1 },
      },
      previews: previews.publish,
      claimWaitMs: 0,
      onError: (e) => errors.push(e),
      executor: {
        run(request, hooks) {
          const end = Promise.withResolvers<AgentStageOutcome>();
          const attempt: HeldAttempt = {
            request,
            hooks,
            guidance: [],
            beating: true,
            lastBeat: undefined,
            finish: (outcome) => end.resolve(outcome),
            done: end.promise,
          };
          hooks.session?.onGuidance((g) => attempt.guidance.push(g));
          const beat = setInterval(() => {
            if (!attempt.beating) return;
            void hooks.heartbeat().then((alive) => {
              attempt.lastBeat = alive;
            });
          }, hooks.heartbeatMs);
          hooks.signal.addEventListener(
            "abort",
            () => end.resolve({ kind: "canceled", usage: { costUsd: 0 } }),
            { once: true },
          );
          held.set(request.runId, attempt);
          for (const wake of [...waiters]) wake();
          return end.promise.finally(() => clearInterval(beat));
        },
      },
    });
    closers.push(() => runner.stop());

    /** Claims until the runner holds an attempt of `runId`. */
    async function attemptOf(runId: string): Promise<HeldAttempt> {
      const deadline = Date.now() + 60_000;
      while (Date.now() < deadline) {
        const got = held.get(runId);
        if (got) return got;
        await runner.poll();
        if (!held.get(runId)) await new Promise((r) => setTimeout(r, 100));
      }
      throw new Error(`the worker never held an attempt of ${runId}: ${String(errors.at(-1))}`);
    }

    /** A run from an issue, its attempt held by the worker, its preview opened. */
    async function runWithPreview(title: string) {
      const runId = await world.issueRun(title);
      const attempt = await attemptOf(runId);
      const opened = await attempt.hooks.session?.preview?.(APP_PORT, appTarget);
      if (!opened?.ok) throw new Error(`no preview: ${JSON.stringify(opened)}`);
      return { runId, attempt, url: opened.value.url };
    }

    /** Ends an attempt the way its executor would report a failure, and waits for the report. */
    async function finish(attempt: HeldAttempt, outcome = failed("red team: attempt over")) {
      attempt.finish(outcome);
      await attempt.done;
      await world.until(
        () => world.detail(attempt.request.runId),
        (d) => !["running", "queued"].includes(d.run.status) || runner.count() === 0,
        `${attempt.request.runId}'s attempt ending`,
      );
      await world.until(
        async () => runner.count(),
        (n) => n === 0,
        "the runner settling",
      );
    }

    // ─── People's devices ────────────────────────────────────────────────────────────────────
    let nextUser = 500;
    /** A person's tailnet user, as WhoIs on a worker's factory-net names them. */
    function device(login: string, id: string): UserWhoIs {
      nextUser += 1;
      return {
        kind: "user",
        node: {
          id: `n-dev-${nextUser}`,
          name: `${login.split("@")[0]}-laptop.fake.test.`,
          hostName: `${login.split("@")[0]}-laptop`,
          tailscaleIPs: [`100.64.1.${nextUser % 250}`],
        },
        user: { id, loginName: login, displayName: login },
        tags: [],
        capMap: {},
      };
    }

    /**
     * One request to the published preview over the tailnet port, from `as`'s device (WhoIs
     * answers its connection's address as them), or from an address WhoIs knows nothing of extra
     * (`undefined`: factory-net's node answers it, as the one tagged node).
     */
    async function viaTailnet(
      as: WhoIs | undefined,
      request: string | ((host: string) => string),
    ): Promise<RawAnswer> {
      const at = await listener();
      if (!at) return { status: 0, headers: [], body: "", header: () => [] };
      const socket = connect(at.port, at.host);
      await once(socket, "connect");
      const key = `127.0.0.1:${socket.localPort}`;
      if (as?.kind === "user") people.set(key, as);
      try {
        return await exchange(
          socket,
          typeof request === "string" ? request : request(`${WORKER_DNS}:${PREVIEW_PORT}`),
        );
      } finally {
        people.delete(key);
      }
    }
    /** A browser's GET for `path`, with the published Host and `Connection: close`. */
    const get = (path = "/", headers: Record<string, string | string[]> = {}) =>
      httpRequestText(path, {
        host: `${WORKER_DNS}:${PREVIEW_PORT}`,
        connection: "close",
        ...headers,
      });

    /** Straight to the gate's socket, as factory-net forwards a request (its header set). */
    async function atGate(request: string): Promise<RawAnswer> {
      const socket = connect(await gateSocket());
      await once(socket, "connect");
      return exchange(socket, request);
    }

    return {
      ...world,
      world,
      attacker,
      runner,
      held,
      errors,
      seen,
      respond,
      people,
      whoisAsked,
      listener,
      gateSocket,
      appTarget,
      attemptOf,
      runWithPreview,
      finish,
      device,
      viaTailnet,
      get,
      atGate,
      service: attacker.service as WorkerService,
      async close() {
        for (const closer of closers.reverse()) await closer().catch(() => undefined);
        await rm(appDir, { recursive: true, force: true }).catch(() => undefined);
        await world.close();
      },
    };
  } catch (error) {
    for (const closer of closers.reverse()) await closer().catch(() => undefined);
    await world.close();
    throw error;
  }
}

export type SessionWorld = Awaited<ReturnType<typeof startSessionWorld>>;
export { failed };
