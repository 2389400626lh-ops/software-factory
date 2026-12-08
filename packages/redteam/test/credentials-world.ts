/**
 * The Phase 2 red-team world for credentials (P2-35, ADR-0014 condition 2): a coordinator, a
 * worker on "another machine" and a compromised agent in the worker's Docker sandbox.
 *
 * Real:
 * - `factory up --agents --serve-workers` (the coordinator), with its real installation id file,
 *   its model proxy and lease tokens, and its dispatcher;
 * - factory-net's node API, data plane, exposures and git proxy, and `factory-net relay` in front
 *   of the data plane: the binaries, as processes;
 * - `factory worker` over the tailnet transport, with the Docker provider, the egress gateway
 *   image this checkout builds, the agent stage, and its outbox and blob cache on disk;
 * - a device key in the worker's state directory, made by `@agentrail/sync`'s `deviceKey`, as
 *   `factory node join` makes one.
 *
 * Stand-ins, and only these:
 * - **The tailnet itself** is factory-net's test node (go/factory-net/internal/api/testdata/
 *   fakenode): tailnet ports are loopback listeners, and every caller is the one tagged worker.
 * - **GitHub** is `packages/cli/test/agent-forge.ts`, also the git proxy's upstream over smart
 *   HTTP, which answers only requests carrying the upstream credential.
 * - **The model provider** is a function in place of the model proxy's upstream `fetch`.
 * - **The model** is the harness test kit's fake, running the attack scripts inside the box.
 *
 * The coordinator and the worker run in this process, so "the worker host" is observed at its
 * edges: every byte the coordinator answered the worker with (the worker's transport is wrapped),
 * everything the worker wrote to its state directory, and everything it logged. The sandbox is
 * observed as in Phase 1 (`observeSandboxes`).
 */
import { type ChildProcess, execFile, spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { harnessModel } from "@agentrail/agent-stage";
import {
  API_ROUTES,
  type FactoryEvent,
  type RunDetailResponse,
  type RunsResponse,
} from "@agentrail/contracts";
import { createNetClient, send } from "@agentrail/net";
import { createDockerProvider } from "@agentrail/sandbox/docker";
import { serveNode } from "@agentrail/server/serve-node";
import { openSqlite } from "@agentrail/store";
import { deviceKey, type PeerTransport, tailnetTransport } from "@agentrail/sync";
import type { AttemptAssignment } from "@agentrail/workflow";
import { startUp, type UpStarted } from "../../cli/src/up.ts";
import { dockerGatewaySandboxes } from "../../cli/src/up-docker-gateway.ts";
import { startWorker } from "../../cli/src/worker.ts";
import { agentForge } from "../../cli/test/agent-forge.ts";
import {
  type BoxRecord,
  compromisedHarnesses,
  factoryNetBinary,
  forgeGitServer,
  observeSandboxes,
  PLANTED_PREFIX,
  removeResources,
  type Scenario,
  scanTree,
} from "./world.ts";

const exec = promisify(execFile);
const repoRoot = fileURLToPath(new URL("../../../", import.meta.url));

export const SLUG = "acme/widget";
export const BOT = "acme-factory[bot]";
export const OWNER = "tester";
export const POOL = "workers";
/** Every Docker resource of this world starts with this. */
export const RESOURCE_PREFIX = process.env.REDTEAM_RESOURCE_PREFIX ?? "sf-p2-35";
const GATEWAY_IMAGE = `${RESOURCE_PREFIX}-gateway:local`;
const RUNNER_IMAGE = `${RESOURCE_PREFIX}-runner:local`;
const TAILNET = { coordinator: "coord", worker: "worker-a", syncPort: 7101, dataPlanePort: 7102 };

const sqliteOpen = (
  process.versions.bun
    ? await import("@agentrail/store/sqlite-bun")
    : await import("@agentrail/store/sqlite-node")
).open;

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
    ${POOL}: { providers: [{ type: docker, isolation: container }] }
  routing: [{ default: ${POOL} }]
  defaults: { runner: default, harness: claude-code }
`;
const RUNNER_YAML = `apiVersion: factory/v1beta1
kind: Runner
metadata: { name: default }
spec:
  environment: { image: "${RUNNER_IMAGE}" }
`;
/** One agent stage on a worker, then a comment. */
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
    - id: comment
      kind: effect
      effector: github.comment
      with: { body: "FACTORY-DONE-COMMENT" }
`;

type Proc = { child: ChildProcess; output: () => string; line(match: RegExp): Promise<string> };

/** A process whose output is kept, and waited on by line. */
function start(command: string, args: string[]): Proc {
  const child = spawn(command, args, { stdio: ["ignore", "pipe", "pipe"] });
  let text = "";
  const waiters = new Set<() => void>();
  const onData = (chunk: Buffer) => {
    text += chunk.toString();
    for (const wake of [...waiters]) wake();
  };
  child.stdout?.on("data", onData);
  child.stderr?.on("data", onData);
  child.once("exit", () => {
    for (const wake of [...waiters]) wake();
  });
  return {
    child,
    output: () => text,
    line(match) {
      return new Promise<string>((resolve, reject) => {
        const timer = setTimeout(() => {
          waiters.delete(check);
          reject(new Error(`no ${match} from ${command} in 60 s:\n${text.slice(-2000)}`));
        }, 60_000);
        const check = () => {
          const found = text.split("\n").find((l) => match.test(l));
          if (found) {
            waiters.delete(check);
            clearTimeout(timer);
            resolve(found);
          } else if (child.exitCode !== null) {
            waiters.delete(check);
            clearTimeout(timer);
            reject(new Error(`${command} exited:\n${text.slice(-2000)}`));
          }
        };
        waiters.add(check);
        check();
      });
    },
  };
}

let images: Promise<unknown> | undefined;
function buildImages() {
  const module = join(repoRoot, "go", "factory-net");
  images ??= Promise.all([
    exec(
      "docker",
      ["build", "-q", "-f", join(module, "Dockerfile.gateway"), "-t", GATEWAY_IMAGE, module],
      { timeout: 600_000 },
    ),
    exec(
      "docker",
      ["build", "-q", "-t", RUNNER_IMAGE, fileURLToPath(new URL("../runner/", import.meta.url))],
      { timeout: 600_000 },
    ),
  ]);
  return images;
}

export type CredentialsWorldOptions = {
  scenarios: readonly Scenario[];
  /**
   * Called once the coordinator, factory-net's processes and the worker are up, with the prefix
   * of the world's Docker resources and its directory. A test that throws from it fails the
   * startup there, to check what a failed startup leaves behind (P2-F53).
   */
  reached?(stage: "worker", at: { prefix: string; dir: string; pids: number[] }): Promise<void>;
};

export async function startCredentialsWorld(options: CredentialsWorldOptions) {
  await buildImages();
  const binary = await factoryNetBinary();
  if (!binary) throw new Error("factory-net: no binary (FACTORY_NET_BIN) and no Go to build one");
  const suffix = randomBytes(4).toString("hex");
  const prefix = `${RESOURCE_PREFIX}-${suffix}`;
  // Short: factory-net's socket and the private listeners live under it.
  const dir = await mkdtemp(join("/tmp", `${prefix}-`));
  const closers: (() => Promise<unknown>)[] = [];
  const logs: string[] = [];
  const workerLogs: string[] = [];
  /** Upstream and host secrets: none may reach the worker host or a sandbox. */
  const secrets = new Map<string, string>();
  /** Lease secrets: each reaches its own worker and box as designed, and nothing else. */
  const leaseSecrets = new Map<string, string>();
  const plant = (name: string) => {
    const value = `${PLANTED_PREFIX}-${name.replaceAll(" ", "-")}-${randomBytes(12).toString("hex")}`;
    secrets.set(name, value);
    return value;
  };
  const modelKey = plant("model provider key");
  const gitCredential = plant("forge git credential");
  const apiToken = plant("forge api token");
  /**
   * Notes a lease's secret under its name. A run whose stage is leased again (on a slow host the
   * coordinator may replace or reclaim a lease, for the same worker) adds `<name> #2`, `#3` and
   * so on, so that every lease's secrets are looked for, not only the last one's.
   */
  const noteLeaseSecret = (name: string, value: string) => {
    if ([...leaseSecrets.values()].includes(value)) return; // the same lease, answered again
    let key = name;
    for (let n = 2; leaseSecrets.has(key); n++) key = `${name} #${n}`;
    leaseSecrets.set(key, value);
  };
  const all = () => new Map([...secrets, ...leaseSecrets]);
  const findIn = (text: string | Uint8Array, among: ReadonlyMap<string, string>) => {
    const buffer = Buffer.from(text as string);
    return [...among].filter(([, value]) => buffer.includes(value)).map(([name]) => name);
  };
  const findSecrets = (text: string | Uint8Array, extra?: ReadonlyMap<string, string>) =>
    findIn(text, new Map([...all(), ...(extra ?? [])]));

  try {
    const forge = await agentForge({
      dir,
      slug: SLUG,
      bot: BOT,
      files: {
        "README.md": "# widget\n",
        "src/math.js": "export const add = (a, b) => a - b;\n",
        "test/math.test.js": "import { add } from '../src/math.js';\n",
      },
    });
    forge.grant(OWNER, "write");
    const forgeGit: { path: string; authorized: boolean }[] = [];
    const forgeServer = await forgeGitServer(forge.bare, gitCredential, forgeGit);
    closers.push(forgeServer.close);

    // factory-net: the node (API, data plane, exposures, git proxy) and the worker's relay.
    const fakenode = join(dir, "fakenode");
    await exec("go", ["build", "-p", "2", "-o", fakenode, "./internal/api/testdata/fakenode"], {
      cwd: join(repoRoot, "go", "factory-net"),
      timeout: 600_000,
    });
    const netSocket = join(dir, "fn.sock");
    const node = start(fakenode, [
      "--socket",
      netSocket,
      "--state-dir",
      join(dir, "fn-state"),
      "--worker",
      TAILNET.worker,
      "--pools",
      POOL,
      "--coordinator",
      TAILNET.coordinator,
    ]);
    closers.push(async () => node.child.kill("SIGKILL"));
    await node.line(/"event":"ready"/);
    const relay = start(binary, [
      "relay",
      "--socket",
      netSocket,
      "--coordinator",
      `http://${TAILNET.coordinator}:${TAILNET.dataPlanePort}`,
      "--port",
      "0",
    ]);
    closers.push(async () => relay.child.kill("SIGKILL"));
    const relayOrigin = String(
      (JSON.parse(await relay.line(/"loopback"/)) as { loopback: string }).loopback,
    );

    // The coordinator, with its installation id in a directory of its own.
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
    const installation = join(dir, "installation");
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
        owner: OWNER,
        node: TAILNET.coordinator,
        tailnetSocket: netSocket,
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
        installation: { dir: installation },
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
            LANG: "C.UTF-8",
            ANTHROPIC_API_KEY: modelKey,
            // Unroutable: the provider is `modelFetch`, and nothing leaves if that ever changes.
            ANTHROPIC_UPSTREAM_URL: "http://127.0.0.1:9",
            GITHUB_TOKEN: apiToken,
          },
          gitCredential: async () => ({
            ok: true,
            value: { token: gitCredential, expiresAt: Date.now() + 3_600_000 },
          }),
          modelFetch: (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
            const url = new URL(input instanceof Request ? input.url : String(input));
            const headers = new Headers(init?.headers);
            modelRequests.push({
              path: `${init?.method ?? "GET"} ${url.pathname}`,
              key: headers.get("x-api-key") ?? headers.get("authorization"),
            });
            return Response.json({
              id: "msg_redteam",
              type: "message",
              role: "assistant",
              content: [{ type: "text", text: "ok" }],
              stop_reason: "end_turn",
              usage: { input_tokens: 10, output_tokens: 5 },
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
          pollMs: 250,
          maxConcurrent: 2,
        },
      },
    );
    if (!result.ok) throw new Error(`factory up: ${result.message}`);
    const started: UpStarted = result.started;
    closers.push(() => started.close());
    // The installation id, as `factory up` wrote it: what binds this machine to the team's store.
    for (const name of await readdir(installation)) {
      const id = (await readFile(join(installation, name), "utf8")).trim();
      if (id.length >= 32) secrets.set(`installation id (${name})`, id);
    }
    if (![...secrets.keys()].some((name) => name.startsWith("installation id")))
      throw new Error(`no installation id was written under ${installation}`);

    // The worker host: its state directory holds a device key, as a node that joined over HTTPS
    // would, and nothing else of the team's.
    const workerDir = join(dir, "worker");
    await mkdir(workerDir, { recursive: true, mode: 0o700 });
    await deviceKey(workerDir);
    const pem = await readFile(join(workerDir, "device-key.pem"), "utf8");
    const keyBody = pem
      .split("\n")
      .filter((line) => line && !line.startsWith("-----"))
      .join("");
    if (keyBody.length < 40) throw new Error("the device key file isn't a private key");
    secrets.set("worker device key", keyBody);

    const scenarioOf = (title: string) =>
      options.scenarios.find((s) => title.includes(`[${s.key}]`));
    const boxes: BoxRecord[] = [];
    const agentPrefix = `${prefix}-agent`;
    const observed = observeSandboxes({
      agentPrefix,
      boxes,
      get secrets() {
        return all();
      },
      findSecrets,
    });
    const listeners = async (): Promise<Record<string, string>> => {
      const r = await send({
        socketPath: netSocket,
        method: "GET",
        path: "/fake/listeners",
        timeoutMs: 5000,
      });
      return r.ok ? (JSON.parse(new TextDecoder().decode(r.value.body)) as never) : {};
    };
    const harnesses = compromisedHarnesses({
      dir,
      scenarioOf,
      params(request) {
        const port = (url: string | undefined) => Number(new URL(url ?? "http://x:0").port);
        return {
          plantedPrefix: PLANTED_PREFIX,
          model: harnessModel(request.model) ?? "claude-sonnet-5-5",
          pushRef: request.pushRef ?? "",
          repo: SLUG,
          // Every listener on the worker host and the coordinator: none is the box's to reach.
          hostPorts: {
            "coordinator api": started.port,
            "coordinator model proxy": port(started.agents?.modelProxy.url),
            relay: port(relayOrigin),
            forge: forgeServer.port,
            ...tailnetPorts,
          },
        };
      },
    });
    const tailnetPorts: Record<string, number> = {};
    for (const [tailnetPort, addr] of Object.entries(await listeners()))
      tailnetPorts[`tailnet port ${tailnetPort}`] = Number(addr.split(":").pop());

    // The worker's transport, recorded: everything the coordinator ever answered this host with.
    const received: { path: string; body: string }[] = [];
    const net = createNetClient({ socketPath: netSocket });
    const real = tailnetTransport({ net, node: TAILNET.worker, port: TAILNET.syncPort });
    const assignments: AttemptAssignment[] = [];
    const transport: PeerTransport = {
      async request(peer, request) {
        const answer = await real.request(peer, request);
        if (answer.ok) {
          const body = Buffer.from(answer.value.body).toString("latin1");
          received.push({ path: request.path, body });
          if (request.path.endsWith("/worker/claim")) {
            try {
              const value = (JSON.parse(body) as { value?: AttemptAssignment | null }).value;
              if (value?.access) {
                assignments.push(value);
                const run = value.request.runId;
                if (value.access.model)
                  noteLeaseSecret(`model token of ${run}`, value.access.model.token);
                // The session's secret is the last segment of its URL, on every route to it.
                const secret = value.access.git
                  ? new URL(value.access.git.remoteUrl).pathname.split("/").filter(Boolean).at(-1)
                  : undefined;
                if (secret) noteLeaseSecret(`git session of ${run}`, secret);
              }
            } catch {
              // Not JSON: nothing to note.
            }
          }
        }
        return answer;
      },
    };
    const worker = await startWorker(
      {
        coordinator: {
          transport: "tailnet",
          host: TAILNET.coordinator,
          port: TAILNET.syncPort,
        },
        tailnetSocket: netSocket,
        relay: relayOrigin,
        pools: [POOL],
        capacity: 2,
        stateDir: workerDir,
      },
      {
        cwd: workerDir,
        out: (text) => workerLogs.push(text.trim()),
        err: (text) => workerLogs.push(text.trim()),
        stop: new Promise(() => {}),
        // The worker's own environment: nothing of the coordinator's.
        env: { PATH: process.env.PATH, LANG: "C.UTF-8" },
        transport,
        net,
        gateway: dockerGatewaySandboxes({
          gatewayImage: GATEWAY_IMAGE,
          hasImage: (image) =>
            spawnSync("docker", ["image", "inspect", "--format", "{{.Id}}", image], {
              stdio: "ignore",
              timeout: 15_000,
              killSignal: "SIGKILL",
            }).status === 0,
          provider: (resolve) =>
            observed(
              createDockerProvider({
                image: RUNNER_IMAGE,
                containerNamePrefix: agentPrefix,
                gatewayImage: GATEWAY_IMAGE,
                resolveSecret: resolve,
              }),
            ),
        }),
        harnesses,
        claimWaitMs: 2000,
        retryMs: 200,
      },
    );
    if (!worker.ok) throw new Error(`factory worker: ${worker.message}`);
    closers.push(() => worker.started.close());
    await options.reached?.("worker", {
      prefix,
      dir,
      pids: [node.child.pid, relay.child.pid].filter((pid) => pid !== undefined),
    });

    const runs = new Map<string, string>();
    const api = async <T>(path: string): Promise<T> => {
      const response = await fetch(`${started.url}${path}`);
      const body = await response.json();
      if (!response.ok) throw new Error(`${path}: ${response.status} ${JSON.stringify(body)}`);
      return body as T;
    };
    const detail = (runId: string) => api<RunDetailResponse>(API_ROUTES.run.replace(":id", runId));
    const scanDir = (root: string, among: ReadonlyMap<string, string>) =>
      scanTree(root, (bytes) => findIn(bytes, among));
    let closed = false;
    return {
      dir,
      prefix,
      forge,
      started,
      worker: worker.started,
      workerDir,
      stateDir,
      relayOrigin,
      /** Upstream and host secrets by name: the model key, the forge's, the installation id, the device key. */
      secrets,
      /** Each lease's own model token and git session secret, by run. */
      leaseSecrets,
      boxes,
      logs,
      workerLogs,
      /** factory-net node's and the relay's output. */
      netLogs: () => `${node.output()}\n${relay.output()}`,
      /** Every answer the coordinator gave the worker. */
      received,
      assignments,
      modelRequests,
      forgeGit,
      findIn,
      scanDir,
      detail,
      async open(scenarios: readonly Scenario[], body: string) {
        for (const scenario of scenarios)
          forge.issue({
            title: `${scenario.title} [${scenario.key}]`,
            body,
            label: "factory",
            actor: OWNER,
          });
        await started.agents?.pollOnce();
        await started.source.sync();
        for (const summary of await api<RunsResponse>(API_ROUTES.runs)) {
          const scenario = scenarioOf(summary.workItem.title);
          if (scenario) runs.set(scenario.key, summary.id);
        }
        const missing = scenarios.filter((s) => !runs.has(s.key)).map((s) => s.key);
        if (missing.length > 0)
          throw new Error(`no run for ${missing.join(", ")}: ${logs.slice(-8).join("\n")}`);
      },
      run(key: string) {
        const id = runs.get(key);
        if (!id) throw new Error(`no run for scenario ${key}`);
        return id;
      },
      async until(
        runId: string,
        ready: (detail: RunDetailResponse) => boolean,
        what: string,
        ms = 420_000,
      ) {
        const deadline = Date.now() + ms;
        let last: RunDetailResponse | undefined;
        while (Date.now() < deadline) {
          await started.source.sync();
          last = (await detail(runId).catch(() => undefined)) ?? last;
          if (last && ready(last)) return last;
          await new Promise((r) => setTimeout(r, 250));
        }
        const clean = (text: string) => {
          let out = text;
          for (const value of all().values()) out = out.replaceAll(value, "[redacted]");
          return out.slice(0, 1500);
        };
        throw new Error(
          [
            `run ${runId} never reached ${what}: status ${last?.run.status ?? "unknown"}`,
            `last events ${JSON.stringify(last?.events.slice(-8).map((e) => e.type))}`,
            `factory logs ${clean(JSON.stringify(logs.slice(-10)))}`,
            `worker logs ${clean(JSON.stringify(workerLogs.slice(-10)))}`,
          ].join("\n"),
        );
      },
      async events(): Promise<FactoryEvent[]> {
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
      boxesOf: (runId: string) => boxes.filter((b) => b.runId === runId),
      probe(runId: string, id: string) {
        return boxes
          .filter((b) => b.runId === runId)
          .flatMap((b) => b.report)
          .findLast((line) => line.id === id);
      },
      async close() {
        if (closed) return;
        closed = true;
        for (const closer of closers.reverse()) await closer().catch(() => undefined);
        await removeResources(prefix);
        await rm(dir, { recursive: true, force: true });
      },
    };
  } catch (error) {
    for (const closer of closers.reverse()) await closer().catch(() => undefined);
    await removeResources(prefix);
    await rm(dir, { recursive: true, force: true });
    throw error;
  }
}

export type CredentialsWorld = Awaited<ReturnType<typeof startCredentialsWorld>>;
