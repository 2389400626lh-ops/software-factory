/**
 * A team coordinator process for P2-F48's cross-process test: the pieces `factory up
 * --serve-workers` composes for a worker's MCP, each the production one, composed here because
 * `up-agents.ts` (the lead's) doesn't call them yet:
 *
 * - the engine and the dispatcher (the workflow fixture's `setup`, on the wall clock), with one
 *   agent stage whose profile grants the tracker's `list_issues`;
 * - `wireMcp`: the broker over a vault the team connected once, the run key ring, the gateway's
 *   TLS front, and a gateway that enforces the run token as agentgateway does (mcp-fakes.ts);
 * - `serveWorkersMcp` given to `serveWorkersAccess` (the lease's model token is a stand-in) and
 *   to `startServeWorkers`, with `remoteMcpAccess(mcp)` and the broker's `leaseAccess`;
 * - `startServeWorkers`: the sync socket, and with `tailnetSocket` factory-net's node, its tailnet
 *   listener and its data plane, as the binary runs them.
 *
 * With `olderDataPlane`, factory-net's data plane answers as one older than this coordinator does:
 * it refuses a start that names an MCP target (its JSON decoder knows no `mcp` field).
 *
 * It prints JSON lines: `ready` (the sync socket, and the gateway's front: its port and public
 * certificate), `run`, `warn`, and `gateway` and `upstream` for what the gateway and the MCP
 * server saw.
 * argv[2]: a JSON file with the state directory, the tailnet's socket and ports, and the timing.
 */
import { readFileSync } from "node:fs";
import type { Principal } from "@agentrail/contracts";
import { createDataPlaneClient } from "@agentrail/net";
import type { CoreSource } from "@agentrail/server";
import {
  compileFactory,
  type FactoryDocument,
  type GitProxy,
  memoryStore,
} from "@agentrail/workflow";
import { createMemoryVault, generateSigningKey, secret } from "../../../broker/src/index.ts";
import { factoryYaml, loadAgent, runnerYaml, setup } from "../../../workflow/test/fixture.ts";
import type { UpArgs } from "../../src/up-args.ts";
import { remoteMcpAccess, wireMcp } from "../../src/up-mcp.ts";
import {
  planServeWorkers,
  serveWorkersAccess,
  serveWorkersMcp,
  startServeWorkers,
} from "../../src/up-serve-workers.ts";
import { fakeMcpAuthorization, MCP_CLIENT_ID, MCP_ISSUER, MCP_RESOURCE } from "../wave3/support.ts";
import { enforcingMcpGateway, trackerUpstream } from "./mcp-fakes.ts";

const config = JSON.parse(readFileSync(process.argv[2] as string, "utf8")) as {
  stateDir: string;
  tailnetSocket?: string;
  syncPort?: number;
  dataPlanePort?: number;
  ttlMs: number;
  heartbeatMs: number;
  olderDataPlane?: boolean;
};
const parent = process.ppid;
setInterval(() => {
  if (process.ppid !== parent) process.exit(1);
}, 500).unref();
const emit = (line: Record<string, unknown>) => process.stdout.write(`${JSON.stringify(line)}\n`);
const log = (line: string) => process.stderr.write(`${line}\n`);

const ACTOR = "bot:acme";
const flow: FactoryDocument = {
  file: ".factory/workflows/implement.yaml",
  data: {
    apiVersion: "factory/v1beta1",
    kind: "WorkflowTemplate",
    metadata: { name: "acme.implement", version: 1 },
    spec: {
      artifacts: { change: { type: "git/change" } },
      stages: [
        {
          id: "implement",
          kind: "agent",
          agent: "implementer",
          profile: "tracker",
          permissions: "workspace_write",
          outputs: ["change"],
        },
      ],
    },
  },
};
const profile: FactoryDocument = {
  file: ".factory/profiles/tracker.yaml",
  data: {
    apiVersion: "factory/v1beta1",
    kind: "TaskProfile",
    metadata: { name: "tracker" },
    spec: {
      mcp: [{ server: "tracker", tools: ["list_issues"] }],
      context: { budget_tokens: 1000 },
    },
  },
};
const compiled = await compileFactory(
  [
    factoryYaml({
      pools: { workers: { providers: [{ type: "docker", isolation: "container" }] } },
      routing: [{ default: "workers" }],
    }),
    runnerYaml,
    flow,
    profile,
  ],
  { loadAgent },
);
if (!compiled.ok) throw new Error(JSON.stringify(compiled.error));

// MCP: the tracker's authorization server and MCP server, faked; the deployment, real.
const clientKey = await generateSigningKey();
const gatewayKey = await generateSigningKey();
const authorization = await fakeMcpAuthorization({ clientKey, actor: ACTOR });
const tracker = trackerUpstream(authorization.as);
const gateway = enforcingMcpGateway({
  gatewayKey,
  upstream(tool, accessToken) {
    const answer = tracker.upstream(tool, accessToken);
    if (tool !== undefined) emit({ event: "upstream", tool, status: answer?.status ?? 404 });
    return answer;
  },
});
const seen = gateway.seen.push.bind(gateway.seen);
gateway.seen.push = (...items) => {
  for (const item of items) emit({ event: "gateway", ...item });
  return seen(...items);
};
const mcp = await wireMcp({
  stateDir: config.stateDir,
  team: "acme",
  clientKey,
  gatewayKey,
  vault: createMemoryVault(),
  grants: [{ server: "tracker", tools: ["list_issues", "delete_issue"] }],
  upstreams: [
    {
      server: "tracker",
      resource: MCP_RESOURCE,
      issuer: MCP_ISSUER,
      tokenEndpoint: `${MCP_ISSUER}/token`,
      revocationEndpoint: `${MCP_ISSUER}/revoke`,
      clientId: MCP_CLIENT_ID,
      scopes: ["read"],
    },
  ],
  transport: async (url, init) => {
    const answer = await authorization.transport(url, init);
    if (!answer) throw new Error(`unexpected outbound call to ${url.origin}`);
    return answer;
  },
  gateway: gateway.runtime,
  onError: (error) => log(`MCP: ${error.message}`),
});
await mcp.connect(
  { issuer: MCP_ISSUER, subject: ACTOR, resource: MCP_RESOURCE },
  {
    refreshToken: secret(
      authorization.as.issueGrant({
        clientId: MCP_CLIENT_ID,
        subject: ACTOR,
        resource: MCP_RESOURCE,
        scopes: ["read"],
      }),
    ),
    scopes: ["read"],
  },
);

// The team's coordinator, as `factory up --serve-workers` plans it.
const plan = planServeWorkers(
  {
    ...(config.tailnetSocket
      ? {
          tailnetSocket: config.tailnetSocket,
          syncPort: config.syncPort,
          dataPlanePort: config.dataPlanePort,
        }
      : {}),
  } as unknown as UpArgs,
  config.stateDir,
  config.stateDir,
  {
    machineKey: () => "machine:test-coordinator",
    host: () => "coord",
    ...(config.olderDataPlane && config.tailnetSocket
      ? { dataPlane: olderDataPlane(config.tailnetSocket) }
      : {}),
  },
);

/** factory-net's data plane as one from before P2-F48 answers: no MCP target. */
function olderDataPlane(socketPath: string) {
  const plane = createDataPlaneClient({ socketPath });
  return {
    ...plane,
    start: (request: Parameters<typeof plane.start>[0]) =>
      "mcp" in request
        ? Promise.resolve({
            ok: false as const,
            error: { code: "bad_request", message: "invalid data-plane request" },
          })
        : plane.start(request),
  };
}
let t: Awaited<ReturnType<typeof setup>> | undefined;
const workerMcp = serveWorkersMcp({
  mint: remoteMcpAccess(mcp),
  lease: async (id) => t?.scheduler.workers.lease(id),
  gateway: mcp.gateway,
});
const refused = async () => ({
  ok: false as const,
  error: { code: "none", message: "no git in this test" },
});
// No git: this test's attempt reports no change, so it needs no session.
const store = memoryStore();
const { git: _git, ...access } = serveWorkersAccess({
  plan,
  store,
  gitProxy: { open: refused, pushes: refused, close: async () => {} } as unknown as GitProxy,
  gitCredential: refused,
  model: {
    mint: async (lease) => ({
      ok: true,
      value: {
        token: `test-token-model-${lease.leaseId.replaceAll(":", "-")}`,
        expiresAt: lease.expiresAt,
      },
    }),
    renew: async () => ({ ok: true, value: undefined }),
    revoke: async () => {},
  },
  mcp: workerMcp,
});
const clock = {
  get now() {
    return Date.now();
  },
} as { now: number };
t = await setup({
  store,
  factory: compiled.value,
  clock,
  leaseTtlMs: config.ttlMs,
  heartbeatMs: config.heartbeatMs,
  scheduler: {
    localWorker: false,
    node: plan.identity.coordinator,
    access: { ...access, broker: mcp.leaseAccess },
    onError: (error) => log(`scheduler: ${error instanceof Error ? error.message : String(error)}`),
  },
});
const owner: Principal = { kind: "user", id: "tester" };
const serving = await startServeWorkers({
  plan,
  stateDir: config.stateDir,
  engine: t.engine,
  scheduler: t.scheduler,
  store: t.store,
  source: { sync: async () => {}, referencesBlob: () => false } as unknown as CoreSource,
  blobs: t.blobs,
  owner,
  pools: ["workers"],
  modelProxyUrl: "http://127.0.0.1:9",
  heartbeatMs: config.heartbeatMs,
  log,
  warn: (message) => {
    log(message);
    emit({ event: "warn", message });
  },
  mcp: workerMcp,
});
emit({
  event: "ready",
  socket: plan.socketPath,
  gateway: { port: mcp.gateway.port, serverName: mcp.gateway.serverName, caPem: mcp.gateway.caPem },
});
const runId = await t.submit({
  workflow: "acme.implement",
  dedupeKey: "acme/app#101",
  source: { type: "github.issue", externalId: "#101", deliveryId: "w-1" },
} as never);
emit({ event: "run", runId });

await new Promise<void>((resolve) => process.once("SIGTERM", () => resolve()));
await serving.close();
await mcp.close();
process.exit(0);
