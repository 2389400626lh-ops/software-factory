// Synthetic coordinator assignments following ADR-0014; a real Docker worker
// runs against smart HTTP for a local repo and replays a recorded Codex turn.
import { execFile, spawn, spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer, request as httpRequest } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import type { HarnessFactory } from "@agentrail/agent-stage";
import {
  codexProtocol,
  createExecDriver,
  MODEL_PROXY_PLACEHOLDER_KEY,
  sandboxProcessRunner,
} from "@agentrail/harness";
import { FIXTURES_DIR } from "@agentrail/harness/testkit/support";
import { createDockerProvider } from "@agentrail/sandbox/docker";
import { type PeerTransport, workerRoutes } from "@agentrail/sync";
import type { AttemptAssignment, AttemptReport, GitProxy, GitSession } from "@agentrail/workflow";
import { describe, expect, it } from "vitest";
import { startFakeGitProxy } from "../../agent-stage/test/fake-git-proxy.ts";
import { baseRequest, forgeRepository } from "../../agent-stage/test/support.ts";
import { startFakeUpstream } from "../../model-proxy/test/fake-upstream.ts";
import { dockerGatewaySandboxes } from "../src/up-docker-gateway.ts";
import { startWorker } from "../src/worker.ts";

const PREFIX = "sf-p2-f36";
const GATEWAY = `${PREFIX}-gateway:local`;
const RUNNER = `${PREFIX}-runner:local`;
const MODEL_TOKEN = "test-token-model";
const SESSION = "/test-session/test-token-git";
const FORGE_TOKEN = "test-token-forge";
const ROOT = resolve(import.meta.dirname, "../../..");
const goDir = join(ROOT, "go/factory-net");
const exec = promisify(execFile);
const docker =
  spawnSync("docker", ["info", "--format", "{{.ServerVersion}}"], { timeout: 15_000 }).status === 0;

/** Expose the test repo under the same two-segment capability as factory-net. */
async function gitDestination(remote: string) {
  const received: { url: string; key: string | undefined; auth: string | undefined }[] = [];
  const server = createServer((req, res) => {
    const url = req.url ?? "";
    const key = req.headers["x-api-key"] as string | undefined;
    const auth = req.headers.authorization;
    received.push({ url, key, auth });
    if (!url.startsWith(`${SESSION}/`) || key !== undefined || auth !== undefined) {
      res.writeHead(403).end();
      return;
    }
    const next = httpRequest(
      remote + url.slice(SESSION.length),
      {
        method: req.method,
        headers: req.headers,
      },
      (response) => {
        res.writeHead(response.statusCode ?? 502, response.headers);
        response.pipe(res);
      },
    );
    next.on("error", () => res.destroy());
    req.pipe(next);
  });
  await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
  return {
    origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    received,
    close: () =>
      new Promise<void>((done) => {
        server.closeAllConnections();
        server.close(() => done());
      }),
  };
}

async function relayFixture(dir: string, model: string, git: string) {
  const bin = join(dir, "relay");
  await exec("go", ["build", "-o", bin, "./internal/relay/testdata/docker-worker"], {
    cwd: goDir,
    timeout: 90_000,
  });
  const child = spawn(bin, [model, git], { stdio: ["ignore", "pipe", "ignore"] });
  const closed = new Promise<void>((done) => child.once("close", () => done()));
  const lines = createInterface({ input: child.stdout });
  try {
    const firstLine = await lines[Symbol.asyncIterator]().next();
    const origin = firstLine.value;
    if (typeof origin !== "string" || !origin.startsWith("http://127.0.0.1:")) {
      throw new Error("relay fixture did not start");
    }
    return {
      origin,
      async close() {
        child.kill();
        await closed;
      },
    };
  } catch (error) {
    child.kill();
    await closed;
    throw error;
  } finally {
    lines.close();
  }
}

const replayCodex: HarnessFactory = async ({ sandbox, root }) => {
  await sandbox.files.write("turn.jsonl", await readFile(join(FIXTURES_DIR, "codex/simple.jsonl")));
  // Read the base URL from the production Codex arguments and use the key its
  // driver gives the harness. A second clone exercises ordinary Git discovery.
  const script = `
    const { execFileSync } = require("node:child_process");
    const { writeFileSync, readFileSync } = require("node:fs");
    const prefix = "model_providers.factory.base_url=";
    const base = JSON.parse(process.argv.find((arg) => arg.startsWith(prefix)).slice(prefix.length));
    const key = process.env.OPENAI_API_KEY;
    const remote = execFileSync("git", ["remote", "get-url", "origin"], { encoding: "utf8" }).trim();
    (async () => {
      if (key !== ${JSON.stringify(MODEL_PROXY_PLACEHOLDER_KEY)}) throw Error("unexpected model key");
      const auth = { Authorization: "Bearer " + key };
      const response = await fetch(base + "/responses", {
        method: "POST",
        headers: auth,
        body: JSON.stringify({ model: "test-model", input: "fixture" }),
      });
      if (!response.ok || !(await response.json()).ok) throw Error("model response was refused");
      const missing = await fetch(base + "/responses", { method: "POST" });
      if (missing.status !== 403) throw Error("model route accepted a missing credential");
      const wrong = await fetch(remote + "/info/refs?service=git-upload-pack", { headers: auth });
      if (wrong.status !== 403) throw Error("Git route accepted a model credential");
      execFileSync("git", ["clone", "-q", remote, "/tmp/fixture-clone"]);
      writeFileSync("worker-change.txt", "changed by the Docker fixture\\n");
      process.stdout.write(readFileSync(${JSON.stringify(`${root}/turn.jsonl`)}));
    })().catch((error) => { console.error(error.message); process.exitCode = 1; });
  `;
  return {
    ok: true,
    value: createExecDriver({
      protocol: codexProtocol(),
      runner: sandboxProcessRunner(sandbox, { root }),
      command: { path: "node", prefixArgs: ["-e", script, "--"] },
    }),
  };
};

function coordinator(
  transport: "unix" | "tailnet",
  assignment: Omit<AttemptAssignment, "claimId">,
  git: GitProxy,
  session: GitSession,
) {
  const { leaseId, ttlMs, heartbeatMs, expiresAt, fence } = assignment.lease;
  let claimed = false;
  const reports = Promise.withResolvers<AttemptReport>();
  const routes = workerRoutes({
    admit() {},
    blobs: {
      read: async () => ({ ok: true, value: null }),
      write: async (_worker, fence, hash, content, mediaType) => ({
        ok: true,
        value: {
          leaseId,
          fence,
          hash,
          sizeBytes: content.byteLength,
          mediaType,
          existing: false,
          at: Date.now(),
        },
      }),
    },
    async hello() {
      return {
        ok: true,
        value: {
          coordinator: "fixture",
          epoch: 1,
          pools: ["worker"],
          tags: [],
          leaseTtlMs: ttlMs,
          heartbeatMs,
          serverTime: Date.now(),
        },
      };
    },
    async claim(_worker, { claimId }, signal) {
      if (claimed) {
        await delay(100, undefined, { signal }).catch(() => {});
        return { ok: true, value: null };
      }
      claimed = true;
      return { ok: true, value: { claimId, ...assignment } };
    },
    async renew() {
      return { ok: true, value: { leaseId, ttlMs, expiresAt } };
    },
    async pushes() {
      const pushes = await git.pushes(session.id);
      if (!pushes.ok) throw new Error("test Git session missing");
      return {
        ok: true,
        value: { leaseId, sessionId: session.id, frozen: false, pushes: pushes.value },
      };
    },
    async report(_worker, _fence, report) {
      reports.resolve(report);
      return { ok: true, value: { leaseId, duplicate: false } };
    },
    async release() {
      return { ok: true, value: { leaseId } };
    },
  });
  const peer: PeerTransport = {
    async request(_address, request) {
      return {
        ok: true,
        value: await routes.handle(
          {
            transport,
            key: fence.holder,
            node: fence.holder,
            roles: ["worker"],
            pools: ["worker"],
          },
          {
            ...request,
            headers: request.headers ?? {},
            body: request.body ?? new Uint8Array(),
            signal: request.signal ?? new AbortController().signal,
          },
        ),
      };
    },
  };
  return { peer, reported: reports.promise };
}

let images: Promise<unknown> | undefined;
function buildImages() {
  images ??= Promise.all([
    exec("docker", ["build", "-q", "-f", join(goDir, "Dockerfile.gateway"), "-t", GATEWAY, goDir], {
      timeout: 180_000,
    }),
    exec("docker", ["build", "-q", "-t", RUNNER, join(ROOT, "packages/agent-stage/test")], {
      timeout: 180_000,
    }),
  ]);
  return images;
}

(docker ? describe : describe.skip)("sf-p2-f36-worker-routes", () => {
  for (const transport of ["tailnet", "unix"] as const) {
    it(`${transport}: clones, pushes and sends a model request with its own credential`, async () => {
      await buildImages();
      const dir = await mkdtemp(join(tmpdir(), `${PREFIX}-`));
      const cleanup: (() => Promise<void>)[] = [() => rm(dir, { recursive: true, force: true })];
      try {
        const forge = await forgeRepository();
        cleanup.unshift(forge.dispose);
        const git = await startFakeGitProxy(forge.bare);
        cleanup.unshift(() => git.stop());
        const model = await startFakeUpstream();
        cleanup.unshift(model.close);
        const runId = "r_docker_routes";
        const pushRef = `refs/heads/factory/${runId}/implement`;
        const work = baseRequest({
          runId,
          stage: "implement",
          baseSha: forge.baseSha,
          agent: {
            meta: {
              name: "fixture",
              description: "Change a file.",
              permissions: "workspace_write",
            },
            instructions: "Change the file.",
            digest: `sha256:${"a".repeat(64)}`,
          },
          pushRef,
          outputs: [{ name: "change", type: "git/change" }],
        });
        work.harness = "codex";
        work.model = "openai/test-model";
        work.pool = {
          name: "worker",
          spec: { providers: [{ type: "docker", isolation: "container" }] },
        };
        work.runner.spec.environment = { image: RUNNER };
        const ttlMs = 120_000;
        const expiresAt = Date.now() + ttlMs;
        const opened = await git.open({
          runId,
          stage: work.stage,
          repo: work.repo.slug,
          upstream: work.repo.cloneUrl,
          pushRefs: [pushRef],
          expiresAt,
          reach: "loopback",
          credential: async () => ({ ok: true, value: { token: FORGE_TOKEN, expiresAt } }),
        });
        if (!opened.ok) throw new Error(opened.error.message);
        const destination = await gitDestination(opened.value.remoteUrl);
        cleanup.unshift(destination.close);
        const relay =
          transport === "tailnet"
            ? await relayFixture(dir, model.url, destination.origin)
            : undefined;
        if (relay) cleanup.unshift(relay.close);

        const node = "fixture-worker";
        const socketPath = join(dir, "rpc.sock");
        const { peer, reported } = coordinator(
          transport,
          {
            lease: {
              leaseId: `${runId}:implement:1:g1e1`,
              fence: { stream: runId, holder: node, epoch: 1, generation: 1 },
              ttlMs,
              remainingMs: ttlMs,
              expiresAt,
              heartbeatMs: 500,
            },
            request: work,
            access: {
              git: { ...opened.value, remoteUrl: destination.origin + SESSION },
              model: { token: MODEL_TOKEN, expiresAt },
            },
          },
          git,
          opened.value,
        );
        const diagnostics: string[] = [];
        const result = await startWorker(
          {
            coordinator: relay
              ? { transport: "tailnet", host: "fixture" }
              : { transport: "unix", socketPath },
            ...(relay
              ? { relay: relay.origin, tailnetSocket: socketPath }
              : { node, modelProxy: model.url }),
            capacity: 1,
            pools: ["worker"],
            stateDir: dir,
          },
          {
            cwd: dir,
            out: () => {},
            err: (line) => diagnostics.push(line),
            stop: new Promise(() => {}),
            transport: peer,
            net: {
              status: async () => ({
                ok: true,
                value: {
                  backendState: "Running",
                  version: "",
                  tailscaleVersion: "",
                  controlURL: "",
                  peers: [],
                  certDomains: [],
                  health: [],
                  exposed: [],
                  self: {
                    id: node,
                    dnsName: node,
                    hostName: node,
                    tailscaleIPs: [],
                    tags: [],
                    online: true,
                  },
                },
              }),
              fetch: async () => {
                throw new Error("unexpected outbound tailnet request");
              },
              // Previews (ADR-0020): no attempt here declares one.
              whois: async () => {
                throw new Error("unexpected preview viewer");
              },
              expose: async () => {
                throw new Error("unexpected preview publication");
              },
              unexpose: async () => {
                throw new Error("unexpected preview unpublication");
              },
            },
            gateway: dockerGatewaySandboxes({
              gatewayImage: GATEWAY,
              provider: (resolveSecret) =>
                createDockerProvider({
                  image: RUNNER,
                  containerNamePrefix: PREFIX,
                  gatewayImage: GATEWAY,
                  resolveSecret,
                }),
            }),
            harnesses: () => ({ codex: replayCodex }),
          },
        );
        if (!result.ok) throw new Error(result.message);
        cleanup.unshift(result.started.close);
        const timeout = new AbortController();
        const outcome = await Promise.race([
          reported.then((report) => report.outcome),
          delay(75_000, undefined, { signal: timeout.signal }).then(() => {
            throw new Error(`worker did not report: ${diagnostics.join("")}`);
          }),
        ]).finally(() => timeout.abort());
        expect(outcome, JSON.stringify(outcome)).toMatchObject({ kind: "submitted" });
        const head = await forge.refSha(pushRef);
        expect(head).toBeDefined();
        expect(outcome).toMatchObject({ artifacts: [{ git: { headSha: head } }] });
        expect(destination.received.map(({ url }) => url)).toEqual(
          expect.arrayContaining([
            `${SESSION}/info/refs?service=git-upload-pack`,
            `${SESSION}/git-receive-pack`,
          ]),
        );
        expect(
          destination.received.every(
            ({ url, auth, key }) =>
              url.startsWith(`${SESSION}/`) && auth === undefined && key === undefined,
          ),
        ).toBe(true);
        expect(model.requests).toHaveLength(1);
        expect(model.requests[0]).toMatchObject({
          method: "POST",
          url: "/openai/v1/responses",
          headers: { authorization: `Bearer ${MODEL_TOKEN}` },
          body: JSON.stringify({ model: "test-model", input: "fixture" }),
        });
        expect(model.requests[0]?.headers["x-api-key"]).toBeUndefined();
        expect(model.requests[0]?.url).not.toContain(SESSION);
      } finally {
        for (const close of cleanup) await close();
      }
    }, 300_000);
  }
});
