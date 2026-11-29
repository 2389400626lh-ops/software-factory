/**
 * The cross-process harness for `factory up --serve-workers` and `factory worker` (ADR-0014,
 * ADR-0018): a coordinator and its workers as real processes, talking over the coordinator's
 * Unix socket (`<state dir>/sync.sock`), with only these stand-ins, all in the test process so
 * they outlive any coordinator:
 *
 * - **GitHub** is `agent-forge.ts` (recorded REST and GraphQL shapes over a real bare repository),
 *   served over HTTP; a test can hold a comment's answer after GitHub committed it, which is a
 *   comment in flight when the coordinator dies.
 * - **The git proxy** is the agent stage's fake (`git http-backend` per session) with factory-net's
 *   Phase 2 lifetime rules, reached over a socket (git-rpc.ts): its sessions lapse on this
 *   process's clock, with or without a coordinator. Or (`gitProxy: "kept"`) the production one:
 *   factory-net's git proxy, supervised by the coordinator and kept for its state directory
 *   (up-git-proxy.ts), in front of the forge's repository over smart HTTP.
 * - **The model provider** is a fake that answers every request; the model proxy in front of it is
 *   the coordinator's own.
 * - **The agent** is a script (worker-proc.ts) that works as the agent stage does with git: it
 *   opens the lease's session, clones through it, commits, pushes and reports the pushed head.
 * - **The tailnet** (`tailnet()`), when a test wants one: factory-net's node API, data plane,
 *   exposures and git proxy, all real, with only the tailnet faked on loopback
 *   (go/factory-net/internal/api/testdata/fakenode), and `factory-net relay` in front of it for
 *   the worker. Both outlive any coordinator, as factory-net does.
 *
 * Processes run on this test's runtime (`process.execPath`), Node with type stripping or Bun.
 */
import { type ChildProcess, execFile, spawn, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import {
  API_ROUTES,
  type FactoryEvent,
  type RunDetailResponse,
  type RunsResponse,
} from "@agentrail/contracts";
import { send } from "@agentrail/net";
import { startFakeGitProxy } from "../../../agent-stage/test/fake-git-proxy.ts";
import { findFactoryNet, keptGitProxyDir } from "../../src/up-git-proxy.ts";
import { type AgentForge, agentForge } from "../agent-forge.ts";
import { type LapsingProxy, lapsingProxy, serveGitRpc } from "./git-rpc.ts";

export const SLUG = "acme/widget";
export const BOT = "acme-factory[bot]";
export const OWNER = "tester";
/** The comment stage's text, so a test counts only its comments (not the run's status comment). */
export const DONE = "FACTORY-DONE-COMMENT";

const FACTORY_YAML = `apiVersion: factory/v1beta1
kind: Factory
metadata: { name: acme }
spec:
  intake:
    sources:
      - id: issues
        type: github.issue_labeled
        filter: { label: factory, repos: [${SLUG}] }
        workflow: acme.remote
  pools:
    workers: { providers: [{ type: local, isolation: direct }] }
  routing: [{ default: workers }]
  defaults: { runner: default, harness: claude-code }
`;
const RUNNER_YAML = `apiVersion: factory/v1beta1
kind: Runner
metadata: { name: default }
spec:
  verify_commands: { test: "true" }
`;
/** An agent stage on a worker, then the pull request, then a comment: two lookup effects. */
const WORKFLOW_YAML = `apiVersion: factory/v1beta1
kind: WorkflowTemplate
metadata: { name: acme.remote, version: 1 }
spec:
  artifacts: { change: { type: git/change } }
  stages:
    - id: implement
      kind: agent
      agent: implement
      permissions: workspace_write
      outputs: [change]
    - id: open_pr
      kind: effect
      effector: github.open_pull_request
      input: change
    - id: comment
      kind: effect
      effector: github.comment
      with: { body: "${DONE}" }
`;

export type Line = Record<string, unknown> & { event?: string };

export type Proc = {
  child: ChildProcess;
  /** Every JSON line it printed, in order. */
  lines: Line[];
  output(): string;
  /** Resolves with the first JSON line that matches. */
  waitFor(match: (line: Line) => boolean, what: string, ms?: number): Promise<Line>;
  exited: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
  /** SIGKILL: a crash. */
  kill(): Promise<void>;
  /** SIGTERM, then waits for the exit. */
  stop(): Promise<void>;
};

function spawnProc(script: string, config: string): Proc {
  return spawnBinary(process.execPath, [fileURLToPath(new URL(script, import.meta.url)), config]);
}

function spawnBinary(command: string, args: string[]): Proc {
  const child = spawn(command, args, { stdio: ["ignore", "pipe", "pipe"] });
  const lines: Line[] = [];
  let text = "";
  let pending = "";
  const waiters = new Set<() => void>();
  const onData = (chunk: Buffer) => {
    const s = chunk.toString();
    text += s;
    pending += s;
    let end = pending.indexOf("\n");
    while (end >= 0) {
      const line = pending.slice(0, end).trim();
      pending = pending.slice(end + 1);
      if (line.startsWith("{"))
        try {
          lines.push(JSON.parse(line) as Line);
        } catch {
          // Not a JSON line.
        }
      end = pending.indexOf("\n");
    }
    for (const wake of [...waiters]) wake();
  };
  child.stdout?.on("data", onData);
  child.stderr?.on("data", (chunk: Buffer) => {
    text += chunk.toString();
  });
  let gone = false;
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) =>
    child.once("exit", (code, signal) => {
      gone = true;
      resolve({ code, signal });
      for (const wake of [...waiters]) wake();
    }),
  );
  return {
    child,
    lines,
    output: () => text,
    waitFor(match, what, ms = 60_000) {
      return new Promise<Line>((resolve, reject) => {
        const check = () => {
          const found = lines.find(match);
          if (found) {
            waiters.delete(check);
            clearTimeout(timer);
            resolve(found);
          } else if (gone) {
            waiters.delete(check);
            clearTimeout(timer);
            reject(new Error(`exited before ${what}:\n${text.slice(-4000)}`));
          }
        };
        const timer = setTimeout(() => {
          waiters.delete(check);
          reject(new Error(`no ${what} in ${ms} ms:\n${text.slice(-4000)}`));
        }, ms);
        waiters.add(check);
        check();
      });
    },
    exited,
    async kill() {
      if (!gone) child.kill("SIGKILL");
      await exited;
    },
    async stop() {
      if (!gone) child.kill("SIGTERM");
      const done = await Promise.race([
        exited.then(() => true),
        new Promise<false>((r) => setTimeout(() => r(false), 20_000)),
      ]);
      if (!done) child.kill("SIGKILL");
      await exited;
    },
  };
}

/** A GitHub served over HTTP from the forge, whose comment answers a test can hold. */
export type ForgeFetch = NonNullable<AgentForge["connection"]["fetch"]>;
type ForgeInterceptor = (
  next: ForgeFetch,
  forge: AgentForge,
) => (...args: Parameters<ForgeFetch>) => Promise<Response | undefined>;

async function forgeServer(forge: AgentForge, intercept?: ForgeInterceptor) {
  const fetch = forge.connection.fetch as ForgeFetch;
  const handle = intercept?.(fetch, forge) ?? fetch;
  let hold: ((body: string) => boolean) | undefined;
  const held: { body: string; res: ServerResponse }[] = [];
  const heldWaiters = new Set<() => void>();
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", async () => {
      const body = Buffer.concat(chunks).toString("utf8");
      const url = new URL(req.url ?? "/", forge.connection.baseUrl);
      const headers: Record<string, string> = {};
      for (const [k, v] of Object.entries(req.headers)) if (typeof v === "string") headers[k] = v;
      const answer = await handle(url, {
        method: req.method ?? "GET",
        headers,
        ...(body ? { body } : {}),
      });
      if (!answer) {
        res.destroy();
        return;
      }
      const comment = req.method === "POST" && /\/issues\/\d+\/comments$/.test(url.pathname);
      if (comment && hold?.(body)) {
        // GitHub committed it; the answer never reaches the coordinator.
        hold = undefined;
        held.push({ body, res });
        for (const wake of [...heldWaiters]) wake();
        return;
      }
      const out: Record<string, string> = {};
      answer.headers.forEach((value, key) => {
        out[key] = value;
      });
      res.writeHead(answer.status, out);
      res.end(Buffer.from(await answer.arrayBuffer()));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    server,
    /** Holds the answer to the next comment POST `match` accepts. Resolves once it is held. */
    holdComment(match: (body: string) => boolean) {
      hold = match;
      return new Promise<string>((resolve) => {
        const check = () => {
          const first = held[0];
          if (!first) return;
          heldWaiters.delete(check);
          resolve(first.body);
        };
        heldWaiters.add(check);
      });
    },
    drop() {
      for (const h of held.splice(0)) h.res.destroy();
    },
  };
}

/** The forge's repository over smart HTTP (`git http-backend`), at `/acme/widget.git`. */
async function forgeHttp(bare: string) {
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const prefix = `/${SLUG}.git`;
    if (!url.pathname.startsWith(`${prefix}/`)) {
      res.writeHead(404).end();
      return;
    }
    const child = spawn("git", ["http-backend"], {
      env: {
        PATH: process.env.PATH ?? "/usr/bin:/bin",
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_PROJECT_ROOT: dirname(bare),
        GIT_HTTP_EXPORT_ALL: "1",
        PATH_INFO: `/${basename(bare)}${url.pathname.slice(prefix.length)}`,
        QUERY_STRING: url.search.slice(1),
        REQUEST_METHOD: req.method ?? "GET",
        CONTENT_TYPE: req.headers["content-type"] ?? "",
        REMOTE_ADDR: "127.0.0.1",
        GIT_CONFIG_COUNT: "1",
        GIT_CONFIG_KEY_0: "http.receivepack",
        GIT_CONFIG_VALUE_0: "true",
        ...(typeof req.headers["git-protocol"] === "string"
          ? { GIT_PROTOCOL: req.headers["git-protocol"] }
          : {}),
        ...(typeof req.headers["content-encoding"] === "string"
          ? { HTTP_CONTENT_ENCODING: req.headers["content-encoding"] }
          : {}),
      },
      stdio: ["pipe", "pipe", "ignore"],
    });
    req.pipe(child.stdin);
    let head = Buffer.alloc(0);
    let started = false;
    child.stdout.on("data", (chunk: Buffer) => {
      if (started) return void res.write(chunk);
      head = Buffer.concat([head, chunk]);
      const end = head.indexOf("\r\n\r\n");
      if (end === -1) return;
      started = true;
      let status = 200;
      const headers: Record<string, string> = {};
      for (const line of head.subarray(0, end).toString("latin1").split("\r\n")) {
        const colon = line.indexOf(":");
        const name = line.slice(0, colon).trim();
        const value = line.slice(colon + 1).trim();
        if (name.toLowerCase() === "status") status = Number.parseInt(value, 10);
        else headers[name] = value;
      }
      res.writeHead(status, headers);
      res.write(head.subarray(end + 4));
    });
    child.on("close", () => {
      if (!started) res.writeHead(500);
      res.end();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/${SLUG}.git`,
    server,
  };
}

/**
 * factory-net, for the production git proxy: the installed or checkout binary, else one built
 * now when Go is installed. Undefined: neither.
 *
 * A binary built here is built once per process, in a directory of its own that lives as long as
 * the process: never in a harness's directory, which its test removes while later tests still use
 * the cached path (CI has no checkout binary, so every tailnet test after the first lost it).
 */
let built: Promise<string | undefined> | undefined;
export function factoryNetBinary(_dir?: string): Promise<string | undefined> {
  const found = findFactoryNet(process.env);
  if (found) return Promise.resolve(found);
  if (spawnSync("go", ["version"]).status !== 0) return Promise.resolve(undefined);
  built ??= (async () => {
    const own = mkdtempSync(join(tmpdir(), "sf-p2-20-bin-"));
    process.once("exit", () => rmSync(own, { recursive: true, force: true }));
    const binary = join(own, "factory-net");
    await promisify(execFile)("go", ["build", "-p", "2", "-o", binary, "./cmd/factory-net"], {
      cwd: resolve(fileURLToPath(new URL(".", import.meta.url)), "../../../../go/factory-net"),
    });
    return binary;
  })();
  return built;
}

/** A model provider that answers every message with a little usage. */
async function modelUpstream() {
  const calls: string[] = [];
  const server = createServer((req, res) => {
    calls.push(`${req.method} ${req.url}`);
    req.resume();
    req.on("end", () => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          id: "msg_test",
          content: [],
          usage: { input_tokens: 3, output_tokens: 2 },
        }),
      );
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, server, calls };
}

const closeServer = (server: Server) =>
  new Promise<void>((resolve) => {
    server.closeAllConnections();
    server.close(() => resolve());
  });

export type CoordinatorOptions = {
  ttlMs: number;
  heartbeatMs: number;
  stateDir?: string;
  modelUpstream?: string;
  /** How much faster the engine's monotonic clock runs: a lookup's redelivery waits 2 min on it. */
  monotonicScale?: number;
  effectVisibilityMs?: number;
  /** More of `factory up`'s options. */
  extra?: Record<string, unknown>;
  /**
   * The git proxy: the lapsing fake in this process (default), or the production one, factory-net's,
   * supervised by the coordinator and kept for its state directory.
   */
  gitProxy?: "fake" | "kept";
  /**
   * On the tailnet (`tailnet()` first): factory-net's clients on the fake node, whose own git proxy
   * holds the sessions, with the sync listener and the data plane on their tailnet ports.
   */
  tailnet?: boolean;
  /**
   * Wave 3's integrations (P2-39), faked in the coordinator process (wave3/support.ts): the
   * credential store's secrets, where Slack's Web API is (a fake in the test process; its Socket
   * Mode URL comes from there too), and the MCP gateway and authorization server, in process.
   */
  wave3?: { secrets: Record<string, string>; slackApi: string };
  recovery?: import("../exit-recovery/checkpoints.ts").RecoveryOptions;
};

export type WorkerOptions = {
  /** A forwarding socket the test can disconnect without stopping the coordinator. */
  socket?: string;
  /** A synthetic response to submit when the requested outputs include a review response. */
  reviewReply?: string;
  /**
   * The attempt opens one production sandbox lane (up-sandboxes.ts) when it starts, and makes every
   * model call through it, as a harness in its box does, with the placeholder key: the lane, not
   * the attempt, holds the lease's token and the model proxy's address.
   */
  lane?: boolean;
  /** Over the tailnet (`tailnet()` first): factory-net's transport, and the relay for its sandboxes. */
  tailnet?: boolean;
  /**
   * The worker offers MCP (P2-F48: `rt.mcp`): its hello says `mcp: true`, and it opens this host's
   * MCP front. The dispatcher gives an attempt whose profile names MCP servers only to such a worker.
   */
  mcp?: boolean;
};

/** The tailnet ports the coordinator uses in these tests: any number does on the fake tailnet. */
export const TAILNET = { coordinator: "coord", syncPort: 7101, dataPlanePort: 7102 } as const;

export type WorkerScript =
  /** Push at once and report. */
  | "push"
  /** Open the session, then wait for `release(runId)` before pushing. */
  | "wait"
  /** Open the session, then never push (until killed). */
  | "hang";

export async function crossProcessHarness(
  options: {
    shortPaths?: boolean;
    /** `.factory/` files in place of (or beside) the default ones, by path under `.factory/`. */
    files?: Record<string, string>;
    interceptForge?: ForgeInterceptor;
  } = {},
) {
  // The tailnet's private sync socket is made under the state directory (packages/sync), and a
  // Unix socket's path is short (104 bytes on macOS): `shortPaths` keeps it under /tmp.
  const dir = await mkdtemp(join(options.shortPaths ? "/tmp" : tmpdir(), "sf-p2-20-"));
  const forge = await agentForge({
    dir,
    slug: SLUG,
    bot: BOT,
    files: { "README.md": "# widget\n", "src/math.js": "export const add = (a, b) => a + b;\n" },
  });
  forge.grant(OWNER, "write");
  const github = await forgeServer(forge, options.interceptForge);
  const http = await forgeHttp(forge.bare);
  const fake = await startFakeGitProxy(forge.bare);
  const proxy: LapsingProxy = lapsingProxy(fake);
  const gitSocket = join(dir, "git.sock");
  const rpc = await serveGitRpc(proxy, gitSocket);
  const model = await modelUpstream();
  const models = [model];
  const checkout = join(dir, "checkout");
  for (const [path, text] of Object.entries({
    "factory.yaml": FACTORY_YAML,
    "runners/default.yaml": RUNNER_YAML,
    "workflows/acme.yaml": WORKFLOW_YAML,
    ...options.files,
  })) {
    await mkdir(dirname(join(checkout, ".factory", path)), { recursive: true });
    await writeFile(join(checkout, ".factory", path), text);
  }
  const stateDir = join(checkout, ".factory-local");
  const socket = join(stateDir, "sync.sock");
  const control = join(dir, "control");
  await mkdir(control, { recursive: true });
  const procs: Proc[] = [];
  let net:
    | { socket: string; relay: string; node: Proc; relayProc: Proc; binary: string }
    | undefined;
  async function startNode(binary: string, socket: string) {
    const node = spawnBinary(binary, [
      "--socket",
      socket,
      "--state-dir",
      join(dir, "fn-state"),
      "--worker",
      "worker-a",
      "--coordinator",
      TAILNET.coordinator,
    ]);
    procs.push(node);
    await node.waitFor((l) => l.event === "ready", "the fake tailnet node");
    return node;
  }
  let configs = 0;
  let coordinatorUrl = "";

  async function config(value: unknown) {
    const file = join(dir, `config-${++configs}.json`);
    await writeFile(file, JSON.stringify(value));
    return file;
  }

  const tailnetOf = () => {
    if (!net) throw new Error("start the tailnet first: h.tailnet()");
    return net;
  };

  /** In team mode loopback proves nothing (ADR-0015): reads go over the owner socket. */
  let ownerReads = false;
  async function api<T>(path: string): Promise<T> {
    if (ownerReads) {
      const r = await send({
        socketPath: join(stateDir, "owner.sock"),
        method: "GET",
        path,
        headers: { host: "localhost", origin: "http://localhost", accept: "application/json" },
        timeoutMs: 10_000,
      });
      if (!r.ok) throw new Error(r.error.message);
      const text = new TextDecoder().decode(r.value.body);
      if (r.value.status !== 200) throw new Error(`${path}: ${r.value.status} ${text}`);
      return JSON.parse(text) as T;
    }
    const response = await fetch(`${coordinatorUrl}${path}`);
    if (!response.ok) throw new Error(`${path}: ${response.status} ${await response.text()}`);
    return (await response.json()) as T;
  }

  const h = {
    dir,
    forge,
    /** The forge's repository over smart HTTP, as the production git proxy reaches it. */
    forgeHttp: http.url,
    proxy,
    model,
    async startModelProvider() {
      const provider = await modelUpstream();
      models.push(provider);
      return provider;
    },
    stateDir,
    socket,
    procs,
    async coordinator(options: CoordinatorOptions) {
      const proc = spawnProc(
        "./coordinator-proc.ts",
        await config({
          checkout,
          stateDir,
          forgeUrl: github.url,
          gitSocket,
          bare: forge.bare,
          modelUpstream: model.url,
          owner: OWNER,
          bot: BOT,
          ...options,
          ...(options.gitProxy === "kept"
            ? { factoryNet: await factoryNetBinary(dir), forgeHttp: http.url }
            : {}),
          ...(options.tailnet
            ? {
                gitProxy: "node",
                forgeHttp: http.url,
                extra: {
                  ...options.extra,
                  tailnetSocket: tailnetOf().socket,
                  dataPlanePort: TAILNET.dataPlanePort,
                  syncPort: options.extra?.syncPort ?? TAILNET.syncPort,
                },
              }
            : {}),
        }),
      );
      procs.push(proc);
      const ready = await proc.waitFor((l) => l.event === "ready", "the coordinator's ready line");
      coordinatorUrl = String(ready.url);
      return proc;
    },
    async worker(name: string, script: WorkerScript = "push", options: WorkerOptions = {}) {
      const proc = spawnProc(
        "./worker-proc.ts",
        await config({
          socket,
          stateDir: join(dir, `worker-${name}`),
          node: `worker-${name}`,
          script,
          control,
          ...options,
          ...(options.tailnet
            ? {
                tailnet: {
                  socket: tailnetOf().socket,
                  host: TAILNET.coordinator,
                  port: TAILNET.syncPort,
                  relay: tailnetOf().relay,
                },
              }
            : {}),
        }),
      );
      procs.push(proc);
      await proc.waitFor((l) => l.event === "ready", `worker ${name}'s welcome`);
      return proc;
    },
    /**
     * The fake tailnet's factory-net node and a relay to the coordinator's data plane, started once,
     * in this process, so they outlive every coordinator. Undefined: no Go to build the node with.
     */
    async tailnet() {
      if (net) return net;
      const binary = await factoryNetBinary(dir);
      if (!binary) return undefined;
      const fake = join(dir, "fakenode");
      await promisify(execFile)(
        "go",
        ["build", "-p", "2", "-o", fake, "./internal/api/testdata/fakenode"],
        {
          cwd: resolve(fileURLToPath(new URL(".", import.meta.url)), "../../../../go/factory-net"),
        },
      );
      const socket = join(dir, "fn.sock");
      const node = await startNode(fake, socket);
      const relayProc = spawnBinary(binary, [
        "relay",
        "--socket",
        socket,
        "--coordinator",
        `http://${TAILNET.coordinator}:${TAILNET.dataPlanePort}`,
        "--port",
        "0",
      ]);
      procs.push(relayProc);
      const ready = await relayProc.waitFor((l) => typeof l.loopback === "string", "the relay");
      net = { socket, relay: String(ready.loopback), node, relayProc, binary: fake };
      return net;
    },
    /** factory-net restarts: its data plane, grants and git sessions are gone; the relay stays. */
    async restartTailnetNode() {
      const current = tailnetOf();
      await current.node.kill();
      current.node = await startNode(current.binary, current.socket);
    },
    /** The fake tailnet's listeners now: tailnet port, and the loopback address serving it. */
    async tailnetListeners(): Promise<Record<string, string>> {
      const r = await send({
        socketPath: tailnetOf().socket,
        method: "GET",
        path: "/fake/listeners",
        timeoutMs: 5000,
      });
      if (!r.ok) throw new Error(r.error.message);
      return JSON.parse(new TextDecoder().decode(r.value.body)) as Record<string, string>;
    },
    /** Reads the coordinator's API over its owner socket from now on (team mode). */
    readAsOwner() {
      ownerReads = true;
    },
    /** Lets a `wait` worker push for `runId`. */
    async release(runId: string) {
      await writeFile(join(control, `go-${runId}`), "");
    },
    /** A labelled issue; the coordinator's intake picks it up. */
    issue(title: string) {
      return forge.issue({ title, body: `${title}.`, label: "factory", actor: OWNER });
    },
    holdComment: github.holdComment,
    dropHeld: github.drop,
    runs: () => api<RunsResponse>(API_ROUTES.runs),
    detail: (runId: string) => api<RunDetailResponse>(API_ROUTES.run.replace(":id", runId)),
    /** Polls until `ready` holds. */
    async until<T>(
      read: () => Promise<T>,
      ready: (value: T) => boolean,
      what: string,
      ms = 90_000,
    ) {
      const deadline = Date.now() + ms;
      let last: T | undefined;
      let error: unknown;
      while (Date.now() < deadline) {
        try {
          last = await read();
          if (ready(last)) return last;
        } catch (e) {
          error = e;
        }
        await new Promise((r) => setTimeout(r, 100));
      }
      throw new Error(
        `never ${what}: ${JSON.stringify(last)?.slice(-3000)} ${String(error ?? "")}\n${procs
          .map((p) => p.output().slice(-2500))
          .join("\n---\n")}`,
      );
    },
    /** The run of the issue numbered `number`, once intake has started it. */
    async runOf(number: number) {
      const runs = await h.until(
        h.runs,
        (list) => list.some((r) => runIssue(r) === number),
        `a run for issue #${number}`,
      );
      return runs.find((r) => runIssue(r) === number)?.id as string;
    },
    /** This issue's comments from the comment stage. */
    doneComments(number: number) {
      return (forge.comments.get(number) ?? []).filter((c) => c.body.includes(DONE));
    },
    pullsOf(runId: string) {
      return forge.pulls.filter((p) => p.head.includes(runId));
    },
    async close() {
      await Promise.allSettled(procs.map((p) => p.kill()));
      // A git proxy kept for the coordinator outlives it by design: not the test, though.
      try {
        const kept = JSON.parse(
          readFileSync(join(keptGitProxyDir(stateDir), "proxy.json"), "utf8"),
        ) as { pid?: number };
        if (kept.pid) process.kill(-kept.pid, "SIGKILL");
      } catch {
        // None kept, or gone.
      }
      await rm(keptGitProxyDir(stateDir), { recursive: true, force: true });
      github.drop();
      proxy.stop();
      await rpc.close();
      await fake.stop();
      await closeServer(github.server);
      await closeServer(http.server);
      await Promise.all(models.map(({ server }) => closeServer(server)));
      await rm(dir, { recursive: true, force: true });
    },
  };
  return h;
}

/** The issue number a run started from (its work item's `#n`). */
function runIssue(run: RunsResponse[number]): number | undefined {
  const n = run.workItem.externalId?.match(/#(\d+)$/)?.[1];
  return n === undefined ? undefined : Number(n);
}

export type Harness = Awaited<ReturnType<typeof crossProcessHarness>>;

export const eventsOf = (d: RunDetailResponse, type: FactoryEvent["type"]) =>
  d.events.filter((e) => e.type === type);
