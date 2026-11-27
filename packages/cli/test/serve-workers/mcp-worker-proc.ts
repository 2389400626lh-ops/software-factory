/**
 * A worker process for P2-F48's cross-process test: `factory worker` as `worker()` runs it, its
 * hello saying `mcp`, with a scripted attempt in place of a harness in a Docker box. The attempt
 * does what the box and its egress gateway would: it takes its lease's MCP lane (this host's
 * front), asks the lane's binding for the token as the egress gateway does outside the box
 * (`gatewayRoutes`), and sends the harness's MCP requests to the front over TLS pinned to it:
 * `tools/list`, the allowed tool, and a tool outside the grant.
 *
 * Then, as a process that kept the token would, it probes every 300 ms until the lease's end has
 * shut every path: the front; on the tailnet, the relay's `/mcp` straight to the coordinator's
 * data plane; and the coordinator's gateway front directly. The token is never printed.
 *
 * It prints JSON lines: `ready` (from `worker()`), `started`, `mcp` (each request's answer),
 * `reported` and `probe`. argv[2]: a JSON file with the coordinator's address and this worker's.
 */
import { readFileSync } from "node:fs";
import type { AgentStageExecutor, AgentStageRequest } from "@agentrail/workflow";
import { gatewayRoutes } from "../../../sandbox/src/gateway.ts";
import { type WorkerExecutorContext, worker } from "../../src/worker.ts";
import { type McpAnswer, mcpCall } from "./mcp-fakes.ts";

const config = JSON.parse(readFileSync(process.argv[2] as string, "utf8")) as {
  socket?: string;
  tailnet?: { socket: string; host: string; port: number; relay: string };
  stateDir: string;
  node: string;
  /** The coordinator's gateway front (public): what a probe with a kept token would try. */
  gateway: { port: number; serverName: string; caPem: string };
};
const parent = process.ppid;
setInterval(() => {
  if (process.ppid !== parent) process.exit(1);
}, 500).unref();
const emit = (line: Record<string, unknown>) =>
  process.stdout.write(`${JSON.stringify({ ...line, at: Date.now() })}\n`);
const status = (a: McpAnswer) => ({
  status: a.status,
  ...(typeof a.body === "object" && a.body !== null
    ? "error" in a.body
      ? { error: (a.body as { error: { message: string } }).error.message }
      : { result: (a.body as { result?: unknown }).result }
    : {}),
});

async function relayCall(relay: string, token: string) {
  try {
    const r = await fetch(`${relay}/mcp`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      signal: AbortSignal.timeout(10_000),
    });
    const text = await r.text();
    let error: string | undefined;
    try {
      error = (JSON.parse(text) as { error?: { message?: string } }).error?.message;
    } catch {
      // A refusal's plain text.
    }
    return { status: r.status, ...(error ? { error } : {}) };
  } catch (e) {
    return { status: 0, error: (e as Error).message.slice(0, 200) };
  }
}

/** Every path a kept token could take, after the attempt. */
function probe(runId: string, front: Parameters<typeof mcpCall>[0], token: string) {
  let n = 0;
  const loop = async () => {
    const call = { method: "tools/call", params: { name: "tracker_list_issues", arguments: {} } };
    emit({
      event: "probe",
      runId,
      front: status(await mcpCall(front, token, call)),
      gateway: status(await mcpCall(config.gateway, token, call)),
      ...(config.tailnet ? { relay: await relayCall(config.tailnet.relay, token) } : {}),
    });
    if (++n < 100) setTimeout(loop, 300);
  };
  void loop();
}

function scripted(ctx: WorkerExecutorContext): AgentStageExecutor {
  return {
    async run(request: AgentStageRequest, hooks) {
      const { runId, stage } = request;
      emit({ event: "started", runId, stage: stage.id, attempt: stage.attempt });
      const usage = { costUsd: 0 };
      let lane: ReturnType<NonNullable<WorkerExecutorContext["mcp"]>>;
      try {
        if (!ctx.mcp) throw new Error("no MCP on this worker");
        // The lane of exactly the lease the runner assigned, ended with the attempt's signal.
        lane = ctx.mcp(hooks.lease, hooks.signal);
      } catch (error) {
        emit({ event: "mcp", step: "lane", error: (error as Error).message });
        return {
          kind: "failed",
          error: { code: "mcp_unavailable", message: "no lane" },
          retryable: false,
          usage,
        };
      }
      try {
        const authority = new URL(lane.mcpServers.gateway ?? "").host;
        const spec = lane.bindSandbox({
          ttlMs: 60_000,
          network: { mode: "allowlist", allow: [authority] },
        });
        // What the egress gateway adds outside the box, for the box's one MCP authority.
        const { routes } = await gatewayRoutes(spec, lane.resolveSecret, lane.gateway);
        const token = routes.find((r) => r.host === authority)?.token;
        if (!token) throw new Error("the lane's binding resolved nothing");
        emit({
          event: "mcp",
          step: "servers",
          servers: lane.mcpServers,
          inSpec: JSON.stringify(spec).includes(token),
        });
        emit({
          event: "mcp",
          step: "list",
          ...status(await mcpCall(lane.gateway, token, { method: "tools/list" })),
        });
        emit({
          event: "mcp",
          step: "call",
          ...status(
            await mcpCall(lane.gateway, token, {
              method: "tools/call",
              params: { name: "tracker_list_issues", arguments: {} },
            }),
          ),
        });
        emit({
          event: "mcp",
          step: "outside",
          ...status(
            await mcpCall(lane.gateway, token, {
              method: "tools/call",
              params: { name: "tracker_delete_issue", arguments: {} },
            }),
          ),
        });
        if (config.tailnet)
          emit({ event: "mcp", step: "relay", ...(await relayCall(config.tailnet.relay, token)) });
        probe(runId, lane.gateway, token);
      } catch (error) {
        emit({ event: "mcp", step: "failed", error: (error as Error).message });
      } finally {
        lane.close();
      }
      emit({ event: "reported", runId });
      return {
        kind: "failed",
        error: { code: "test_done", message: "done" },
        retryable: false,
        usage,
      };
    },
  };
}

const stop = new Promise<string>((resolve) => process.once("SIGTERM", () => resolve("SIGTERM")));
process.exitCode = await worker(
  {
    ...(config.tailnet
      ? {
          coordinator: {
            transport: "tailnet" as const,
            host: config.tailnet.host,
            port: config.tailnet.port,
          },
          tailnetSocket: config.tailnet.socket,
          relay: config.tailnet.relay,
        }
      : { coordinator: { transport: "unix" as const, socketPath: config.socket as string } }),
    pools: ["workers"],
    capacity: 1,
    stateDir: config.stateDir,
    node: config.node,
    readyJson: true,
  },
  {
    cwd: config.stateDir,
    out: (text) => process.stdout.write(text),
    err: (text) => process.stderr.write(text),
    stop,
    executor: scripted,
    providers: ["docker"],
    mcp: true,
    claimWaitMs: 2000,
    retryMs: 200,
  },
);
process.exit();
