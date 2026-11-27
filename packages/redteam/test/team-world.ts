/**
 * The Phase 2 red-team world for a team's coordinator (P2-35): `factory up --agents
 * --serve-workers` in this process, in team mode, with the real defences in front of the attacker.
 *
 * Real: the server with its three listeners (loopback TCP, the owner's 0600 socket, the tailnet
 * browser listener behind its private socket), the directory and the run domain in one engine,
 * approvals with the directory's policies, the dispatcher behind the sync server's worker routes
 * (both the Unix socket and the tailnet listener with its WhoIs authenticator), core's leases,
 * the model proxy, and factory-net's git proxy: the binary, supervised as `factory up` does.
 *
 * Stand-ins, and only these:
 * - **The tailnet** is `fakeTailnet()`: WhoIs answers from a table the test fills, and `expose`
 *   remembers which private socket serves which tailnet port. A request "from the tailnet" is one
 *   this file sends to that private socket with `Factory-Net-Remote-Addr` set, which is exactly
 *   what factory-net forwards (go/factory-net/internal/api/expose.go overwrites the header).
 * - **factory-net's data plane** is a recorder of the grants the coordinator installs, renews and
 *   revokes. The Docker suite (credentials.test.ts) runs the real one.
 * - **GitHub** is `packages/cli/test/agent-forge.ts`, also served over smart HTTP as the git
 *   proxy's upstream, which answers only requests carrying the upstream credential.
 * - **Workers** are the test itself, speaking the worker protocol with `workerClient` over the
 *   tailnet listener, as an honest worker, a stale one or another node would.
 *
 * Nothing here needs Docker, so these attacks run in the general check.
 */
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmodSync, mkdtempSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import {
  API_ROUTES,
  type DirectoryCommand,
  type FactoryEvent,
  type InboxItem,
  type Role,
  type RunDetailResponse,
  type RunsResponse,
  TEAM_API_ROUTES,
} from "@agentrail/contracts";
import type { DirectorySnapshot } from "@agentrail/directory";
import {
  type DataPlaneGrant,
  type NetClient,
  REMOTE_ADDR_HEADER,
  send,
  type WhoIs,
} from "@agentrail/net";
import { serveNode } from "@agentrail/server/serve-node";
import { openSqlite } from "@agentrail/store";
import { FACTORY_CAPABILITY, NODE_HEADER, type PeerTransport, workerClient } from "@agentrail/sync";
import {
  type AttemptAssignment,
  type GitProxy,
  type GitSessionRequest,
  gitChangeHash,
  type WorkerService,
} from "@agentrail/workflow";
import { OWNER_SOCKET_HEADERS } from "../../cli/src/team-client.ts";
import { startUp, type UpStarted } from "../../cli/src/up.ts";
import { superviseGitProxy } from "../../cli/src/up-git-proxy.ts";
import { type AgentForge, agentForge } from "../../cli/test/agent-forge.ts";
import { factoryNetBinary, forgeGitServer } from "./world.ts";

const exec = promisify(execFile);

export const SLUG = "acme/widget";
export const BOT = "acme-factory[bot]";
/** The coordinator host's owner: their GitHub login, and their directory id after `team init`. */
export const OWNER_LOGIN = "tester";
export const OWNER_ID = "sam.owner";
/** The coordinator's tailnet name and the ports it serves there. */
export const TAILNET = { host: "mini", webPort: 8443, syncPort: 7350, dataPlanePort: 7351 };
export const POOL = "workers";
export const DONE = "FACTORY-DONE-COMMENT";

const sqliteOpen = (
  process.versions.bun
    ? await import("@agentrail/store/sqlite-bun")
    : await import("@agentrail/store/sqlite-node")
).open;

const GIT_ENV = {
  PATH: process.env.PATH ?? "/usr/bin:/bin",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_TERMINAL_PROMPT: "0",
};
const git = (cwd: string, args: string[]) =>
  exec("git", args, { cwd, env: GIT_ENV, timeout: 60_000 }).then((r) => r.stdout.trim());

const FACTORY_YAML = `apiVersion: factory/v1beta1
kind: Factory
metadata: { name: acme }
spec:
  intake:
    sources:
      - id: issues
        type: github.issue_labeled
        filter: { label: factory, repos: [${SLUG}] }
        workflow: acme.team
  pools:
    ${POOL}: { providers: [{ type: docker, isolation: container }] }
  routing: [{ default: ${POOL} }]
  defaults: { runner: default, harness: claude-code }
`;
const RUNNER_YAML = `apiVersion: factory/v1beta1
kind: Runner
metadata: { name: default }
spec:
  verify_commands: { test: "true" }
`;
/**
 * An agent stage on a worker, then one approval by anyone holding the approver role except the
 * requester (ADR-0015), on the web or from a Slack card, then a comment.
 */
const WORKFLOW_YAML = `apiVersion: factory/v1beta1
kind: WorkflowTemplate
metadata: { name: acme.team, version: 1 }
spec:
  artifacts: { change: { type: git/change } }
  risk: { default: low }
  stages:
    - id: implement
      kind: agent
      agent: implement
      permissions: workspace_write
      outputs: [change]
    - { id: review, kind: approval, policy: one }
    - id: comment
      kind: effect
      effector: github.comment
      with: { body: "${DONE}" }
  approvals:
    one:
      approvers: { static: ["role:approver"] }
      count: 1
      exclude: [requester, agent, last_pusher]
      binds_to: change
      channels: [web, slack]
`;

// ─── The tailnet stand-in ────────────────────────────────────────────────────────────────────────

export type TailnetCaller = { addr: string; node: string };

/**
 * factory-net's node API as far as a coordinator uses it. WhoIs answers from `nodes`; `expose`
 * records the private socket behind each tailnet port.
 */
export function fakeTailnet(host: string) {
  const nodes = new Map<string, WhoIs>();
  const exposed = new Map<number, string>();
  let next = 20;
  const address = () => `100.64.0.${next++}`;
  const net: Pick<NetClient, "whois" | "expose" | "unexpose" | "status"> = {
    async whois(addr) {
      const ip = addr.replace(/:\d+$/, "");
      const who = nodes.get(ip);
      return who
        ? { ok: true, value: who }
        : { ok: false, error: { code: "not_found", message: `no tailnet node at ${addr}` } };
    },
    async expose(request) {
      exposed.set(request.port, request.target);
      return {
        ok: true,
        value: { port: request.port, target: request.target, tls: request.tls ?? "none" },
      };
    },
    async unexpose(port) {
      exposed.delete(port);
      return { ok: true, value: undefined };
    },
    async status() {
      return {
        ok: true,
        value: {
          backendState: "Running",
          version: "fake",
          tailscaleVersion: "fake",
          controlURL: "",
          peers: [],
          certDomains: [],
          health: [],
          exposed: [],
          self: {
            id: "nCoordinator",
            dnsName: `${host}.fake.test.`,
            hostName: host,
            tailscaleIPs: ["100.64.0.10"],
            tags: ["tag:factory-coordinator"],
            online: true,
          },
        },
      };
    },
  };
  return {
    net,
    /** The private socket factory-net forwards a tailnet port to. */
    socketOf(port: number): string {
      const target = exposed.get(port);
      if (!target?.startsWith("unix:"))
        throw new Error(`nothing is exposed on tailnet port ${port}`);
      return target.slice("unix:".length);
    },
    /** A person's own device, as WhoIs reports it. */
    person(login: string, id: string, hostName = `${login.split("@")[0]}-laptop`): TailnetCaller {
      const ip = address();
      nodes.set(ip, {
        kind: "user",
        node: { id: `n-${hostName}`, name: `${hostName}.fake.test.`, hostName, tailscaleIPs: [ip] },
        user: { id, loginName: login, displayName: login },
        tags: [],
        capMap: {},
      });
      return { addr: `${ip}:41641`, node: hostName };
    },
    /** A tagged node with a factory worker grant for `pools`. */
    worker(hostName: string, pools: string[]): TailnetCaller {
      const ip = address();
      nodes.set(ip, {
        kind: "tagged",
        node: { id: `n-${hostName}`, name: `${hostName}.fake.test.`, hostName, tailscaleIPs: [ip] },
        user: null,
        tags: ["tag:factory-worker"],
        capMap: { [FACTORY_CAPABILITY]: [{ role: "worker", pools }] },
      });
      return { addr: `${ip}:41641`, node: hostName };
    },
  };
}

/** factory-net's data plane, as the coordinator drives it: a record of every grant's life. */
function dataPlaneRecorder() {
  const grants = new Map<string, DataPlaneGrant & { revoked: boolean }>();
  return {
    grants,
    plane: {
      start: async (request: { port: number; modelTarget: string; owner?: string }) => ({
        ok: true as const,
        value: request,
      }),
      stop: async () => ({ ok: true as const, value: undefined }),
      async installGrant(grant: DataPlaneGrant) {
        grants.set(grant.id, { ...grant, revoked: false });
        return { ok: true as const, value: undefined };
      },
      async renewGrant(id: string, expiresAt: number) {
        const grant = grants.get(id);
        if (!grant || grant.revoked)
          return { ok: false as const, error: { code: "not_found", message: "no such grant" } };
        grant.expiresAt = expiresAt;
        return { ok: true as const, value: undefined };
      },
      async revokeGrant(id: string) {
        const grant = grants.get(id);
        if (grant) grant.revoked = true;
        return { ok: true as const, value: undefined };
      },
    },
  };
}

// ─── The world ───────────────────────────────────────────────────────────────────────────────────

export type HttpAnswer = { status: number; headers: Record<string, string>; text: string };
/** A commit ready to push through a git session: `head` on top of `parent`, for `ref`. */
export type PreparedPush = {
  repo: string;
  remoteUrl: string;
  ref: string;
  parent: string;
  head: string;
  discard(): Promise<void>;
};
/** git's refusal, and which step it came from. The session's URL is taken out of `error`. */
export type PushRefused = { ok: false; step: "clone" | "commit" | "push"; error: string };

function refusal(step: PushRefused["step"], remoteUrl: string, error: unknown): PushRefused {
  const e = error as { stderr?: string; message?: string };
  const text = String(e.stderr || e.message || error);
  return { ok: false, step, error: text.replaceAll(remoteUrl, "<git session>").slice(0, 600) };
}
export type SessionRecord = { id: string; runId: string; remoteUrl: string; attempt: number };

export type TeamUser = {
  id: string;
  roles: Role[];
  tailnet?: { login: string; id: string };
  slack?: { team: string; user: string };
};

export type AttackWorker = TailnetCaller & {
  service: WorkerService;
  /** Hello, as a Docker worker with one free slot. */
  hello(): ReturnType<WorkerService["hello"]>;
  /** One claim under `claimId`, waiting up to `waitMs` for work. */
  claim(claimId: string, waitMs?: number): ReturnType<WorkerService["claim"]>;
};

const decoder = new TextDecoder();
const answerOf = (value: {
  status: number;
  headers: Record<string, string>;
  body: Uint8Array;
}): HttpAnswer => ({
  status: value.status,
  headers: value.headers,
  text: decoder.decode(value.body),
});

export async function startTeamWorld(options: { leaseTtlMs?: number; heartbeatMs?: number } = {}) {
  const binary = await factoryNetBinary();
  if (!binary) throw new Error("factory-net: no binary (FACTORY_NET_BIN) and no Go to build one");
  // Short: Unix sockets live under the state directory, and a socket's path is at most 104 bytes.
  const dir = await mkdtemp(join("/tmp", "sf-p2-35-"));
  const closers: (() => Promise<unknown>)[] = [];
  const logs: string[] = [];
  const secrets = new Map<string, string>();
  const plant = (name: string) => {
    const value = `test-token-redteam-${name.replaceAll(" ", "-")}-${randomBytes(12).toString("hex")}`;
    secrets.set(name, value);
    return value;
  };
  const modelKey = plant("model provider key");
  const gitCredential = plant("forge git credential");
  const apiToken = plant("forge api token");

  try {
    const forge: AgentForge = await agentForge({
      dir,
      slug: SLUG,
      bot: BOT,
      files: { "README.md": "# widget\n", "src/math.js": "export const add = (a, b) => a - b;\n" },
    });
    forge.grant(OWNER_LOGIN, "write");
    const forgeGit: { path: string; authorized: boolean }[] = [];
    const forgeServer = await forgeGitServer(forge.bare, gitCredential, forgeGit);
    closers.push(forgeServer.close);

    // factory-net's git proxy, supervised as `factory up` supervises it; sessions are recorded as
    // the coordinator opens them, so a test knows which session belonged to which attempt.
    const supervised = await superviseGitProxy({ binary, onLog: (line) => logs.push(line) });
    if (!supervised.ok) throw new Error(`git proxy: ${supervised.error.message}`);
    closers.push(() => supervised.value.close());
    const real = supervised.value.proxy;
    const sessions: SessionRecord[] = [];
    const gitProxy: GitProxy = {
      ...real,
      async open(request: GitSessionRequest) {
        const opened = await real.open(request);
        if (opened.ok && !sessions.some((s) => s.id === opened.value.id))
          sessions.push({
            id: opened.value.id,
            runId: request.runId,
            remoteUrl: opened.value.remoteUrl,
            attempt: request.stage.attempt,
          });
        return opened;
      },
    };

    const tailnet = fakeTailnet(TAILNET.host);
    const plane = dataPlaneRecorder();

    const checkout = join(dir, "checkout");
    for (const [path, text] of Object.entries({
      "factory.yaml": FACTORY_YAML,
      "runners/default.yaml": RUNNER_YAML,
      "workflows/acme.yaml": WORKFLOW_YAML,
    })) {
      await mkdir(dirname(join(checkout, ".factory", path)), { recursive: true });
      await writeFile(join(checkout, ".factory", path), text);
    }
    const stateDir = join(checkout, ".factory-local");
    const modelRequests: { path: string; key: string | null }[] = [];
    const result = await startUp(
      {
        port: 0,
        stateDir,
        webDir: undefined,
        demo: false,
        agents: true,
        serveWorkers: true,
        devUnsafeLocalSandbox: false,
        owner: OWNER_LOGIN,
        node: TAILNET.host,
        // Never dialled: the node API and the data plane are the stand-ins above.
        tailnetSocket: join(dir, "factory-net.sock"),
        webPort: TAILNET.webPort,
        syncPort: TAILNET.syncPort,
        dataPlanePort: TAILNET.dataPlanePort,
      },
      {
        serve: serveNode,
        openStore: (path) => openSqlite(sqliteOpen, path),
        cwd: checkout,
        out: (text) => logs.push(text.trim()),
        err: (text) => logs.push(text.trim()),
        stop: new Promise(() => {}),
        agents: {
          connection: {
            ...forge.connection,
            tokenProvider: { getToken: async () => ({ ok: true, value: apiToken }) },
          },
          bot: {
            login: BOT,
            principal: { kind: "bot", id: BOT, displayName: BOT },
            git: { name: BOT, email: "4242+acme-factory[bot]@users.noreply.github.com" },
          },
          env: {
            PATH: process.env.PATH,
            ANTHROPIC_API_KEY: modelKey,
            // Unroutable: the provider is `modelFetch`, and nothing leaves if that ever changes.
            ANTHROPIC_UPSTREAM_URL: "http://127.0.0.1:9",
          },
          gitProxy,
          gitCredential: async () => ({
            ok: true,
            value: { token: gitCredential, expiresAt: Date.now() + 3_600_000 },
          }),
          modelFetch: (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
            const url = new URL(input instanceof Request ? input.url : String(input));
            const headers = new Headers(init?.headers);
            modelRequests.push({ path: url.pathname, key: headers.get("x-api-key") });
            return Response.json({
              id: "msg_redteam",
              type: "message",
              role: "assistant",
              content: [{ type: "text", text: "ok" }],
              stop_reason: "end_turn",
              usage: { input_tokens: 3, output_tokens: 2 },
            });
          }) as typeof fetch,
          resolveRepo: async () => ({
            ok: true,
            value: {
              cloneUrl: `http://127.0.0.1:${forgeServer.port}/${SLUG}.git`,
              baseRef: "main",
              baseSha: forge.baseSha,
            },
          }),
          cloneUrl: () => forge.bare,
          intervalMs: 3_600_000,
          pollMs: 50,
          leaseTtlMs: options.leaseTtlMs ?? 60_000,
          heartbeatMs: options.heartbeatMs ?? 1000,
          effectVisibilityMs: 3000,
          serveWorkers: {
            net: tailnet.net,
            dataPlane: plane.plane as never,
            machineKey: () => "machine:redteam-coordinator",
          },
        },
      },
    );
    if (!result.ok) throw new Error(`factory up: ${result.message}`);
    const started: UpStarted = result.started;
    closers.push(() => started.close());
    const agents = started.agents;
    if (!agents?.team) throw new Error("factory up didn't start as a team's coordinator");
    const ownerSocket = join(stateDir, "owner.sock");

    // ─── Channels ────────────────────────────────────────────────────────────────────────────

    /** The CLI on the coordinator host: the owner's 0600 socket. */
    async function owner(method: string, path: string, body?: unknown): Promise<HttpAnswer> {
      const sent = await send({
        socketPath: ownerSocket,
        method,
        path,
        headers: {
          ...OWNER_SOCKET_HEADERS,
          ...(body === undefined ? {} : { "content-type": "application/json" }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        timeoutMs: 15_000,
      });
      if (!sent.ok) throw new Error(`owner socket: ${sent.error.message}`);
      return answerOf(sent.value);
    }
    const webHost = `${TAILNET.host}:${TAILNET.webPort}`;
    const tailnetHeaders = (caller: TailnetCaller, body?: unknown) => ({
      host: webHost,
      origin: `http://${webHost}`,
      accept: "application/json",
      [REMOTE_ADDR_HEADER]: caller.addr,
      ...(body === undefined ? {} : { "content-type": "application/json" }),
    });
    /** A browser on the tailnet, as factory-net forwards it to the browser listener. */
    async function web(
      caller: TailnetCaller,
      method: string,
      path: string,
      body?: unknown,
    ): Promise<HttpAnswer> {
      const sent = await send({
        socketPath: tailnet.socketOf(TAILNET.webPort),
        method,
        path,
        headers: tailnetHeaders(caller, body),
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        timeoutMs: 15_000,
      });
      if (!sent.ok) throw new Error(`tailnet browser listener: ${sent.error.message}`);
      return answerOf(sent.value);
    }
    /**
     * An SSE stream held open from the tailnet. `frames` grows as events arrive, `raw` is every
     * byte the server sent, and `ended` says the server closed it.
     */
    function stream(caller: TailnetCaller, path: string) {
      const state = {
        status: 0,
        raw: "",
        frames: [] as FactoryEvent[],
        ended: false,
        close: () => {},
      };
      const opened = new Promise<typeof state>((resolve, reject) => {
        const req = httpRequest(
          {
            socketPath: tailnet.socketOf(TAILNET.webPort),
            path,
            method: "GET",
            headers: { ...tailnetHeaders(caller), accept: "text/event-stream" },
          },
          (res) => {
            state.status = res.statusCode ?? 0;
            let buffer = "";
            res.setEncoding("utf8");
            res.on("data", (chunk: string) => {
              state.raw += chunk;
              buffer += chunk;
              let end = buffer.indexOf("\n\n");
              while (end !== -1) {
                const data = buffer
                  .slice(0, end)
                  .split("\n")
                  .filter((line) => line.startsWith("data: "))
                  .map((line) => line.slice(6))
                  .join("");
                buffer = buffer.slice(end + 2);
                if (data) state.frames.push(JSON.parse(data) as FactoryEvent);
                end = buffer.indexOf("\n\n");
              }
            });
            const done = () => {
              state.ended = true;
            };
            res.on("end", done);
            res.on("close", done);
            res.on("error", done);
            resolve(state);
          },
        );
        req.once("error", reject);
        state.close = () => req.destroy();
        req.end();
      });
      return opened;
    }

    // ─── The directory ───────────────────────────────────────────────────────────────────────

    /** One directory change by the owner (an admin), on the owner socket. */
    async function directoryChange(command: DirectoryCommand | Record<string, unknown>) {
      const answer = await owner("POST", TEAM_API_ROUTES.users, command);
      if (answer.status !== 202)
        throw new Error(`directory change refused: ${answer.status} ${answer.text}`);
    }
    const directory = async () => {
      const snapshot = (await agents.team?.directory()) as DirectorySnapshot | null;
      if (!snapshot) throw new Error("no directory yet");
      return snapshot;
    };

    // `factory team init`, as the CLI sends it: the solo factory becomes a team.
    const init = await owner("POST", TEAM_API_ROUTES.users, {
      kind: "initialize",
      id: OWNER_ID,
      github: { kind: "github", login: OWNER_LOGIN, id: 1001 },
    });
    if (init.status !== 202) throw new Error(`team init refused: ${init.status} ${init.text}`);

    async function addUser(user: TeamUser): Promise<TailnetCaller | undefined> {
      await directoryChange({
        kind: "add_user",
        user: {
          id: user.id,
          roles: user.roles,
          identities: [
            ...(user.tailnet ? [{ kind: "tailnet" as const, ...user.tailnet }] : []),
            ...(user.slack ? [{ kind: "slack" as const, ...user.slack }] : []),
          ],
        },
      });
      return user.tailnet ? tailnet.person(user.tailnet.login, user.tailnet.id) : undefined;
    }

    // ─── Runs ────────────────────────────────────────────────────────────────────────────────

    const ownerJson = async <T>(path: string): Promise<T> => {
      const answer = await owner("GET", path);
      if (answer.status !== 200) throw new Error(`${path}: ${answer.status} ${answer.text}`);
      return JSON.parse(answer.text) as T;
    };
    const detail = (runId: string) =>
      ownerJson<RunDetailResponse>(API_ROUTES.run.replace(":id", runId));
    async function until<T>(
      read: () => Promise<T>,
      ready: (value: T) => boolean,
      what: string,
      ms = 60_000,
    ): Promise<T> {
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
        await new Promise((r) => setTimeout(r, 50));
      }
      throw new Error(
        `never ${what}: ${JSON.stringify(last)?.slice(-2000)} ${String(error ?? "")}\n${logs.slice(-15).join("\n")}`,
      );
    }
    /** The id of the run whose work item's title is `title`, once there is one. */
    async function runTitled(title: string): Promise<string> {
      const runs = await until(
        () => ownerJson<RunsResponse>(API_ROUTES.runs),
        (list) => list.some((r) => r.workItem.title === title),
        `a run titled ${title}`,
      );
      return runs.find((r) => r.workItem.title === title)?.id as string;
    }
    /** A labelled GitHub issue by the owner, and the run intake starts from it. */
    async function issueRun(title: string): Promise<string> {
      forge.issue({ title, body: `${title}.`, label: "factory", actor: OWNER_LOGIN });
      await agents?.pollOnce();
      return runTitled(title);
    }

    // ─── Workers ─────────────────────────────────────────────────────────────────────────────

    /** A tagged tailnet node with a worker grant, speaking the worker protocol as itself. */
    function worker(hostName: string): AttackWorker {
      const caller = tailnet.worker(hostName, [POOL]);
      const transport: PeerTransport = {
        async request(_peer, request) {
          const sent = await send({
            socketPath: tailnet.socketOf(TAILNET.syncPort),
            method: request.method,
            path: request.path,
            headers: {
              ...request.headers,
              [NODE_HEADER]: caller.node,
              [REMOTE_ADDR_HEADER]: caller.addr,
            },
            ...(request.body === undefined ? {} : { body: request.body }),
            timeoutMs: request.timeoutMs ?? 15_000,
            ...(request.signal ? { signal: request.signal } : {}),
          } as Parameters<typeof send>[0]);
          if (!sent.ok)
            return { ok: false, error: { code: "unreachable", message: sent.error.message } };
          return { ok: true, value: sent.value };
        },
      };
      const service = workerClient({
        transport,
        coordinator: { transport: "tailnet", host: TAILNET.host, port: TAILNET.syncPort },
      });
      return {
        ...caller,
        service,
        hello: () =>
          service.hello(caller.node, {
            protocol: 1,
            version: "redteam",
            pools: [POOL],
            providers: ["docker"],
            harnesses: ["claude-code"],
            capacity: { agents: 1 },
          }),
        claim: (claimId, waitMs = 5000) =>
          service.claim(
            caller.node,
            { claimId, free: 1, pools: [POOL], waitMs },
            new AbortController().signal,
          ),
      };
    }

    /**
     * What an agent has ready before it pushes: a clone made through a lease's git session, with
     * one commit that adds `file` on top of `ref` (or of the default branch, when no push made
     * `ref` yet). Kept until `discard`, so a test can push it later with nothing in between: a
     * refusal then is the push's own, not a clone's (P2-F53, review R3c M4).
     */
    async function prepare(
      remoteUrl: string,
      ref: string,
      file: string,
    ): Promise<{ ok: true; value: PreparedPush } | PushRefused> {
      const work = await mkdtemp(join(dir, "push-"));
      const repo = join(work, "repo");
      const discard = () => rm(work, { recursive: true, force: true });
      let step: PushRefused["step"] = "clone";
      try {
        await git(work, ["clone", "-q", remoteUrl, "repo"]);
        // Start from the run's branch when an earlier push made one.
        await git(repo, ["fetch", "-q", "origin", ref]).then(
          () => git(repo, ["checkout", "-q", "FETCH_HEAD"]),
          () => undefined,
        );
        step = "commit";
        const parent = await git(repo, ["rev-parse", "HEAD"]);
        await writeFile(join(repo, file), `${file} ${randomBytes(4).toString("hex")}\n`);
        await git(repo, ["add", "-A"]);
        await git(repo, [
          "-c",
          "user.name=Worker",
          "-c",
          "user.email=worker@example.test",
          "commit",
          "-q",
          "-m",
          `Change ${file}`,
        ]);
        const head = await git(repo, ["rev-parse", "HEAD"]);
        return { ok: true, value: { repo, remoteUrl, ref, parent, head, discard } };
      } catch (error) {
        await discard();
        return refusal(step, remoteUrl, error);
      }
    }

    /** `git push` of a prepared commit, and nothing else: no clone, no fetch. */
    async function pushPrepared(
      prepared: PreparedPush,
    ): Promise<{ ok: true; head: string } | PushRefused> {
      try {
        await git(prepared.repo, ["push", "-q", "origin", `HEAD:${prepared.ref}`]);
        return { ok: true, head: prepared.head };
      } catch (error) {
        return refusal("push", prepared.remoteUrl, error);
      }
    }

    /**
     * What an agent does with a lease's git session: clones through it, commits a file, and pushes
     * to `ref`. Resolves with the pushed head, or with git's refusal and the step it came from.
     */
    async function push(
      remoteUrl: string,
      ref: string,
      file: string,
    ): Promise<{ ok: true; head: string } | PushRefused> {
      const prepared = await prepare(remoteUrl, ref, file);
      if (!prepared.ok) return prepared;
      try {
        return await pushPrepared(prepared.value);
      } finally {
        await prepared.value.discard();
      }
    }

    /**
     * The two requests a push is made of, sent straight to a git session: the receive-pack
     * advertisement, and the POST git's client sends first (a flush packet, which a live session
     * answers 200 and records nothing for). Their statuses: the proxy's own word on whether the
     * session admits a push.
     */
    async function pushAdmission(
      remoteUrl: string,
    ): Promise<{ advertise: number; receive: number }> {
      const status = async (path: string, init?: RequestInit) => {
        const response = await fetch(`${remoteUrl}/${path}`, init);
        await response.arrayBuffer();
        return response.status;
      };
      return {
        advertise: await status("info/refs?service=git-receive-pack"),
        receive: await status("git-receive-pack", {
          method: "POST",
          headers: { "content-type": "application/x-git-receive-pack-request" },
          body: "0000",
        }),
      };
    }

    /** The outcome an honest worker reports for a pushed head. */
    function submitted(assignment: AttemptAssignment, headSha: string) {
      const { request } = assignment;
      const change = {
        repo: request.repo.slug,
        ref: request.pushRef as string,
        baseRef: request.repo.baseRef,
        baseSha: request.repo.baseSha,
        headSha,
      };
      return {
        outcome: {
          kind: "submitted" as const,
          artifacts: [
            { name: "change", type: "git/change", hash: gitChangeHash(change), git: change },
          ],
          usage: { costUsd: 0.01 },
          summary: `Changed ${request.runId}.`,
        },
      };
    }

    /**
     * An honest attempt of `runId` by `worker`: claims until it holds one, pushes a commit that
     * adds `file`, and reports the pushed head.
     */
    async function work(by: AttackWorker, runId: string, file: string) {
      const hello = await by.hello();
      if (!hello.ok) throw new Error(`hello refused: ${JSON.stringify(hello)}`);
      const claimed = await until(
        () => by.claim(`claim-${randomBytes(6).toString("hex")}`, 2000),
        (r) => !r.ok || r.value !== null,
        `${by.node} being offered an attempt of ${runId}`,
      );
      if (!claimed.ok || !claimed.value)
        throw new Error(`claim refused: ${JSON.stringify(claimed)}`);
      const assignment = claimed.value;
      if (assignment.request.runId !== runId)
        throw new Error(`${by.node} was offered ${assignment.request.runId}, not ${runId}`);
      const pushed = await push(
        assignment.access.git?.remoteUrl as string,
        assignment.request.pushRef as string,
        file,
      );
      if (!pushed.ok) throw new Error(`push failed: ${pushed.error}`);
      const reported = await by.service.report(
        by.node,
        assignment.lease.fence,
        submitted(assignment, pushed.head),
      );
      if (!reported.ok) throw new Error(`report refused: ${JSON.stringify(reported)}`);
      return { assignment, head: pushed.head };
    }

    let closed = false;
    return {
      dir,
      stateDir,
      work,
      forge,
      started,
      agents,
      logs,
      secrets,
      sessions,
      /** Every data-plane grant the coordinator installed, by id, with whether it was revoked. */
      dataPlaneGrants: plane.grants,
      modelRequests,
      forgeGit,
      tailnet,
      /** The coordinator's loopback URL: what any process on its host can reach. */
      loopbackUrl: started.url,
      syncSocket: join(stateDir, "sync.sock"),
      owner,
      ownerJson,
      web,
      stream,
      directory,
      directoryChange,
      addUser,
      detail,
      until,
      runTitled,
      issueRun,
      worker,
      push,
      prepare,
      pushPrepared,
      pushAdmission,
      submitted,
      inbox: () => ownerJson<InboxItem[]>(API_ROUTES.inbox),
      events: async (): Promise<FactoryEvent[]> => {
        await started.source.sync();
        const out: FactoryEvent[] = [];
        let after: FactoryEvent["id"] | undefined;
        for (;;) {
          const page = await started.source.events({ limit: 500, ...(after ? { after } : {}) });
          if (!page.ok) throw new Error(page.error);
          out.push(...page.events);
          if (page.events.length < 500) return out;
          after = page.events.at(-1)?.id;
        }
      },
      async close() {
        if (closed) return;
        closed = true;
        for (const closer of closers.reverse()) await closer().catch(() => undefined);
        await rm(dir, { recursive: true, force: true });
      },
    };
  } catch (error) {
    for (const closer of closers.reverse()) await closer().catch(() => undefined);
    await rm(dir, { recursive: true, force: true });
    throw error;
  }
}

export type TeamWorld = Awaited<ReturnType<typeof startTeamWorld>>;

/** A private (0700) directory under /tmp, short enough for the Unix sockets made inside it. */
export function privateDir(prefix: string): string {
  const dir = mkdtempSync(join("/tmp", prefix));
  chmodSync(dir, 0o700);
  return dir;
}
