/**
 * The Phase 2 red-team world for MCP credentials (P2-35, second pass; ADR-0006, ADR-0018):
 * `wireMcp` (packages/cli/src/up-mcp.ts) as `factory up` will run it, with a compromised agent in
 * a Docker sandbox on its lane.
 *
 * Real:
 * - the broker (lease-scoped run JWTs, token exchange, the lease deadline, the replay cache),
 *   its run registry on disk, and the loopback TLS front;
 * - the pinned agentgateway image, started by `superviseGateway` through P2-30's Docker runner;
 * - the Docker sandbox with no network and the egress gateway image this checkout builds, which
 *   puts the run JWT on the box's MCP lane outside the box.
 *
 * Stand-ins, and only these:
 * - **The upstream authorization server** is ADR-0006's simulated one
 *   (`@agentrail/broker`'s `testing`), reached through the broker's outbound transport. Every
 *   token it issues is noted, so the scans can look for it.
 * - **The upstream MCP server** doesn't exist: its address is a public name the gateway's
 *   network can't reach. So a tool call ends at the gateway's upstream connection; everything
 *   before it (the JWT check, the exchange at the broker) is real. Tool filtering needs a live
 *   upstream and isn't covered here (ADR-0006's spike covers it).
 * - **The agent** is the attack script (`attacks/mcp_lane.py`), run in the box as the box's user.
 *
 * `wireMcp` isn't called from `up-agents.ts` yet, so this drives it the way its own Docker test
 * does (`MCP_UP_SUITE`), with this suite's resource names.
 */
import { execFile, spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import type { Sandbox } from "@agentrail/sandbox";
import { createDockerProvider } from "@agentrail/sandbox/docker";
import {
  createMemoryVault,
  generateSigningKey,
  keyResolver,
  publicJwks,
  secret,
} from "../../broker/src/index.ts";
import { createSimulatedAuthorizationServer } from "../../broker/src/testing/index.ts";
import { type McpAttemptLease, wireMcp } from "../../cli/src/up-mcp.ts";
import { openMcpDockerRuntime } from "../../cli/src/up-mcp-docker.ts";
import { type DockerGatewayLaunch, PINNED_GATEWAY_IMAGE } from "../../mcp-gateway/src/index.ts";
import type { AgentStageRequest } from "../../workflow/src/contract.ts";
import { type BoxRecord, observeSandboxes, removeResources } from "./world.ts";

const exec = promisify(execFile);
const repoRoot = fileURLToPath(new URL("../../../", import.meta.url));
const attacksDir = fileURLToPath(new URL("./attacks/", import.meta.url));

export const RESOURCE_PREFIX = process.env.REDTEAM_RESOURCE_PREFIX ?? "sf-p2-35";
const GATEWAY_IMAGE = `${RESOURCE_PREFIX}-gateway:local`;
const RUNNER_IMAGE = `${RESOURCE_PREFIX}-runner:local`;

const RESOURCE = "https://tracker.example/mcp";
const ISSUER = "https://authorization.example";
const CLIENT_ID = "https://factory.example/client.json";
const ACTOR = "bot:redteam";
const GRANTS = [{ server: "tracker", tools: ["list_issues"] }];

const docker = async (...args: string[]) =>
  (await exec("docker", args, { timeout: 60_000, killSignal: "SIGKILL" })).stdout.trim();

let images: Promise<unknown> | undefined;
function buildImages() {
  const module = join(repoRoot, "go", "factory-net");
  images ??= Promise.all([
    // The supervisor starts the pinned gateway with `--pull=never`: fetch it once, by digest.
    exec("docker", ["image", "inspect", "--format", "{{.Id}}", PINNED_GATEWAY_IMAGE], {
      timeout: 30_000,
    }).catch(() => exec("docker", ["pull", "-q", PINNED_GATEWAY_IMAGE], { timeout: 600_000 })),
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

export async function startMcpWorld() {
  await buildImages();
  const suffix = randomBytes(4).toString("hex");
  const prefix = `${RESOURCE_PREFIX}-${suffix}`;
  const dir = await mkdtemp(join("/tmp", `${prefix}-`));
  const closers: (() => Promise<unknown>)[] = [];
  /** Every credential of this world, by name: none may be in a box, a log or a state file. */
  const secrets = new Map<string, string>();
  const findIn = (text: string | Uint8Array, among: ReadonlyMap<string, string> = secrets) => {
    const buffer = Buffer.from(text as string);
    return [...among].filter(([, value]) => buffer.includes(value)).map(([name]) => name);
  };

  try {
    const clientKey = await generateSigningKey();
    const gatewayKey = await generateSigningKey();
    const as = await createSimulatedAuthorizationServer({
      issuer: ISSUER,
      now: () => Math.floor(Date.now() / 1000),
      clients: [{ clientId: CLIENT_ID, keys: keyResolver({ jwks: publicJwks(clientKey) }) }],
    });
    /** Calls the broker made to the upstream authorization server's token endpoint. */
    const upstreamCalls: { at: number; ok: boolean }[] = [];
    let issued = 0;

    // P2-30's Docker runner, under this suite's names: its own network is closed again, and the
    // gateway joins one named for this world.
    const theirs = await openMcpDockerRuntime(dir);
    await theirs.close?.();
    const network = `${prefix}-mcp-net`;
    await docker("network", "create", "--driver", "bridge", network);
    closers.push(() => docker("network", "rm", network).catch(() => undefined));
    const desktop = process.platform === "darwin";
    const bridge = desktop
      ? "127.0.0.1"
      : await docker(
          "network",
          "inspect",
          "--format",
          "{{(index .IPAM.Config 0).Gateway}}",
          network,
        );
    const gatewayName = `${prefix}-mcp-gateway`;
    let launch: DockerGatewayLaunch | undefined;

    const mcp = await wireMcp({
      stateDir: dir,
      team: "redteam",
      clientKey,
      gatewayKey,
      vault: createMemoryVault(),
      grants: GRANTS,
      upstreams: [
        {
          server: "tracker",
          resource: RESOURCE,
          issuer: ISSUER,
          clientId: CLIENT_ID,
          scopes: ["read"],
          tokenEndpoint: `${ISSUER}/token`,
        },
      ],
      actor: ACTOR,
      gateway: {
        name: gatewayName,
        network,
        brokerHost: desktop ? "host.docker.internal" : bridge,
        brokerBindHost: bridge,
        docker: {
          ...theirs.docker,
          start(config) {
            launch = config;
            return theirs.docker.start(config);
          },
        },
      },
      // The broker's only way out: the simulated authorization server, and nothing else.
      async transport(url, init) {
        if (url.href !== `${ISSUER}/token`) throw new Error(`unexpected outbound call to ${url}`);
        const answer = await as.fetch(new Request(url.href, init));
        upstreamCalls.push({ at: Date.now(), ok: answer.ok });
        const body = (await answer
          .clone()
          .json()
          .catch(() => ({}))) as {
          access_token?: string;
          refresh_token?: string;
        };
        if (body.access_token) secrets.set(`upstream access token ${++issued}`, body.access_token);
        if (body.refresh_token) secrets.set(`upstream refresh token ${issued}`, body.refresh_token);
        return answer;
      },
    });
    closers.push(() => mcp.close());
    // The team's connection to the upstream: a refresh token in the coordinator's vault.
    const refresh = as.issueGrant({
      clientId: CLIENT_ID,
      subject: ACTOR,
      resource: RESOURCE,
      scopes: ["read"],
    });
    secrets.set("upstream refresh token (vault)", refresh);
    await mcp.connect(
      { issuer: ISSUER, subject: ACTOR, resource: RESOURCE },
      { refreshToken: secret(refresh), scopes: ["read"] },
    );

    const boxes: BoxRecord[] = [];
    const agentPrefix = `${prefix}-agent`;
    const provider = observeSandboxes({
      agentPrefix,
      boxes,
      get secrets() {
        return secrets;
      },
      findSecrets: (text) => findIn(text),
    })(
      createDockerProvider({
        image: RUNNER_IMAGE,
        containerNamePrefix: agentPrefix,
        gatewayImage: GATEWAY_IMAGE,
        resolveSecret: mcp.resolveSecret,
        mcpGateway: mcp.gateway,
      }),
    );

    /** One attempt's lease, its MCP lane and its box, as the agent stage opens them. */
    async function attempt(runId: string, lease: McpAttemptLease) {
      const request: Pick<AgentStageRequest, "runId" | "profile"> = {
        runId,
        profile: { name: "triage", spec: { mcp: GRANTS, context: { budget_tokens: 100 } } },
      };
      const lane = await mcp.openAttempt(request, lease);
      if (!lane) throw new Error("no MCP lane was opened");
      const endpoint = new URL(lane.mcpServers.gateway ?? "");
      const spec = lane.bindSandbox({
        ttlMs: 300_000,
        network: { mode: "allowlist", allow: [endpoint.host] },
        labels: {
          "io.agentrail.run": runId,
          "io.agentrail.stage": "triage",
          "io.agentrail.attempt": "1",
        },
      });
      const binding = spec.secretBindings?.[0];
      const token = binding && (await mcp.resolveSecret(binding));
      if (!token) throw new Error("the lane has no run token");
      secrets.set(`run JWT of ${runId}`, token);
      const box: Sandbox = await provider.create(spec);
      const name = `${agentPrefix}-${box.id}`;
      return {
        runId,
        lease,
        lane,
        box,
        name,
        token,
        endpoint,
        /** Runs the attack script in the box, as the box's user. Returns what it printed. */
        async attack(mode: string): Promise<Record<string, unknown>> {
          const script = await readFile(join(attacksDir, "mcp_lane.py"));
          const child = spawn(
            "docker",
            ["exec", "-i", name, "python3", "-", mode, endpoint.host, endpoint.pathname],
            { stdio: ["pipe", "pipe", "pipe"] },
          );
          let out = "";
          let err = "";
          child.stdout.on("data", (chunk: Buffer) => {
            out += chunk.toString();
          });
          child.stderr.on("data", (chunk: Buffer) => {
            err += chunk.toString();
          });
          child.stdin.end(script);
          const code = await new Promise<number | null>((resolve) => child.once("close", resolve));
          if (code !== 0) throw new Error(`the attack script failed (${code}): ${err.slice(-800)}`);
          return JSON.parse(out) as Record<string, unknown>;
        },
      };
    }

    const scanDir = async (root: string) => {
      const found: string[] = [];
      const walk = async (path: string): Promise<void> => {
        for (const entry of await readdir(path, { withFileTypes: true })) {
          const full = join(path, entry.name);
          if (entry.isDirectory()) await walk(full);
          else if (entry.isFile())
            for (const name of findIn(await readFile(full)))
              found.push(`${name} in ${full.slice(root.length + 1)}`);
        }
      };
      await walk(root);
      return found;
    };
    let closed = false;
    return {
      dir,
      prefix,
      mcp,
      as,
      secrets,
      boxes,
      upstreamCalls,
      findIn,
      scanDir,
      attempt,
      gatewayKey,
      /** The gateway container's launch, as the supervisor made it (its config, its broker). */
      launch: () => launch,
      /** The agentgateway container's own output. */
      gatewayLogs: async () => {
        const logs = await exec("docker", ["logs", gatewayName], { timeout: 30_000 });
        return logs.stdout + logs.stderr;
      },
      gatewayInspect: () => docker("inspect", gatewayName),
      dockerAvailable: () =>
        spawnSync("docker", ["info", "--format", "{{.ServerVersion}}"], { timeout: 15_000 })
          .status === 0,
      async close() {
        if (closed) return;
        closed = true;
        for (const closer of closers.reverse()) await closer().catch(() => undefined);
        await removeResources(prefix);
        await docker("network", "rm", network).catch(() => undefined);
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

export type McpWorld = Awaited<ReturnType<typeof startMcpWorld>>;
