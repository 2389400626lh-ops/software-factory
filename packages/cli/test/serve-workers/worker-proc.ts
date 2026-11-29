/**
 * A worker process for the cross-process tests: `factory worker` as `worker()` runs it, with a
 * scripted agent instead of a harness in a sandbox. The agent works as the agent stage does with
 * git: it opens the lease's session through the runner, clones through it, commits, pushes to the
 * request's push ref, and reports the head it pushed. It also calls the model proxy once with the
 * lease's token.
 *
 * It prints one JSON line per thing a test waits for: `ready` (the coordinator's welcome, from
 * `worker()` itself), `started`, `model`, `session`, `pushed`, and `probe` lines: once it holds a
 * session, every 400 ms until it is killed, whether that session's git URL still answers and
 * whether the model proxy still takes the lease's token, with the time. Those keep going after the
 * attempt ends, to watch the lease's grants lapse on their own clocks.
 *
 * With `lane`, the attempt opens one production sandbox lane (up-sandboxes.ts) as it starts, and
 * every model call, probes included, goes through that lane with the placeholder key, as a
 * harness's would: the lane holds the token and the model proxy's address it was opened with.
 *
 * argv[2]: a JSON file with the coordinator's socket, this worker's node id and its script.
 */
import { execFile } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { MODEL_PROXY_PLACEHOLDER_KEY } from "@agentrail/harness";
import {
  type AgentStageExecutor,
  type AgentStageOutcome,
  type AgentStageRequest,
  gitChangeHash,
} from "@agentrail/workflow";
import { agentSandboxes } from "../../src/up-sandboxes.ts";
import { type WorkerExecutorContext, worker } from "../../src/worker.ts";

const config = JSON.parse(readFileSync(process.argv[2] as string, "utf8")) as {
  socket: string;
  stateDir: string;
  node: string;
  script: "push" | "wait" | "hang";
  control: string;
  lane?: boolean;
  reviewReply?: string;
  /** Over the tailnet: factory-net's socket, the coordinator's host and port, and the relay. */
  tailnet?: { socket: string; host: string; port: number; relay: string };
  /** Offer MCP (P2-F48): the hello says so, and this host's MCP front opens. */
  mcp?: boolean;
};

const parent = process.ppid;
setInterval(() => {
  if (process.ppid !== parent) process.exit(1);
}, 500).unref();

const run = promisify(execFile);
const GIT_ENV = {
  PATH: process.env.PATH ?? "/usr/bin:/bin",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_TERMINAL_PROMPT: "0",
};
const git = (cwd: string, args: string[]) =>
  run("git", args, { cwd, env: GIT_ENV, timeout: 30_000 }).then((r) => r.stdout.trim());
const emit = (line: Record<string, unknown>) =>
  process.stdout.write(`${JSON.stringify({ ...line, at: Date.now() })}\n`);
const usage = { costUsd: 0.01 };

async function modelCall(base: string | undefined, token: string | undefined) {
  if (!base || !token) return { status: 0, error: "no model proxy or token" };
  try {
    const response = await fetch(`${base}/anthropic/v1/messages`, {
      method: "POST",
      headers: { "x-api-key": token, "content-type": "application/json" },
      body: JSON.stringify({ model: "claude-sonnet-5-5", max_tokens: 10, messages: [] }),
      signal: AbortSignal.timeout(5000),
    });
    await response.arrayBuffer();
    return { status: response.status };
  } catch (error) {
    return { status: 0, error: (error as Error).message };
  }
}

/** One model call: where the attempt reaches the proxy, with what key. */
type Model = () => ReturnType<typeof modelCall>;

/** Watches one session's grants until the process dies. */
function probe(runId: string, remoteUrl: string, model: Model) {
  let dead = 0;
  const loop = async () => {
    let answered = false;
    let gitError: string | undefined;
    try {
      await run("git", ["ls-remote", remoteUrl], { env: GIT_ENV, timeout: 5000 });
      answered = true;
    } catch (error) {
      answered = false;
      gitError = String((error as { stderr?: unknown }).stderr ?? error).slice(0, 300);
    }
    const called = await model();
    emit({
      event: "probe",
      runId,
      git: answered,
      model: called.status,
      ...(gitError ? { gitError } : {}),
    });
    // Both grants gone for good: nothing more to watch.
    dead = !answered && called.status !== 200 ? dead + 1 : 0;
    if (dead < 5) setTimeout(loop, 400);
  };
  void loop();
}

const until = (done: () => boolean, signal: AbortSignal) =>
  new Promise<void>((resolve) => {
    const check = () => {
      if (signal.aborted || done()) return resolve();
      setTimeout(check, 100);
    };
    check();
  });

function scripted(ctx: WorkerExecutorContext): AgentStageExecutor {
  return {
    async run(request: AgentStageRequest, hooks): Promise<AgentStageOutcome> {
      const { runId, stage } = request;
      emit({ event: "started", runId, stage: stage.id, attempt: stage.attempt });
      const beat = setInterval(() => void hooks.heartbeat(), Math.max(200, hooks.heartbeatMs));
      const work = await mkdtemp(join(tmpdir(), "sf-p2-20-agent-"));
      try {
        const token = ctx.token(hooks.lease);
        let model: Model = () => modelCall(ctx.modelProxyUrl(), token);
        if (config.lane) {
          // One lane for the attempt, opened now: the production local lane's key-swapping
          // forwarder, pinned to the model proxy's address as it is now.
          const lanes = agentSandboxes({ devLocal: true, env: process.env });
          const opened = await lanes.open(
            {
              runId,
              stage,
              pool: request.pool,
              runToken: token ?? "",
              modelProxyUrl: ctx.modelProxyUrl() ?? "",
            },
            hooks.signal,
          );
          if (!opened.ok) return { kind: "failed", error: opened.error, retryable: true, usage };
          // It stays open after the attempt, for the probes, until the process dies.
          const lane = opened.value;
          model = () => modelCall(lane.modelProxyUrl, MODEL_PROXY_PLACEHOLDER_KEY);
        }
        emit({ event: "model", runId, ...(await model()) });
        const opened = await ctx.git.open({
          runId,
          stage,
          repo: request.repo.slug,
          upstream: request.repo.cloneUrl,
          pushRefs: request.pushRef ? [request.pushRef] : [],
          credential: async () => ({ ok: false, error: { code: "none", message: "none" } }),
          expiresAt: 0,
          reach: "loopback",
        });
        if (!opened.ok) return { kind: "failed", error: opened.error, retryable: true, usage };
        const session = opened.value;
        emit({ event: "session", runId, id: session.id });
        probe(runId, session.remoteUrl, model);
        if (config.script === "hang") await until(() => false, hooks.signal);
        if (config.script === "wait")
          await until(() => existsSync(join(config.control, `go-${runId}`)), hooks.signal);
        if (hooks.signal.aborted) {
          emit({ event: "aborted", runId });
          return { kind: "canceled", usage };
        }
        const ref = request.pushRef as string;
        await git(work, ["clone", "-q", session.remoteUrl, "repo"]);
        const repo = join(work, "repo");
        const review = config.reviewReply
          ? request.outputs.find((output) => output.type === "text/review_response")
          : undefined;
        if (review) {
          await git(repo, ["fetch", "-q", "origin", ref]);
          await git(repo, ["checkout", "-q", "--detach", "FETCH_HEAD"]);
        }
        await writeFile(join(repo, `change-${runId}.txt`), `${runId} ${stage.attempt}\n`);
        await git(repo, ["add", "-A"]);
        await git(repo, [
          "-c",
          "user.name=Factory",
          "-c",
          "user.email=factory@example.test",
          "commit",
          "-q",
          "-m",
          `Change for ${runId}`,
        ]);
        await git(repo, ["push", "-q", "origin", `HEAD:${ref}`]);
        const head = await git(repo, ["rev-parse", "HEAD"]);
        const pushes = await ctx.git.pushes(session.id);
        if (
          !pushes.ok ||
          !pushes.value.some((p) => p.ref === ref && p.newSha === head && p.accepted)
        )
          return {
            kind: "failed",
            error: { code: "push_unconfirmed", message: JSON.stringify(pushes) },
            retryable: true,
            usage,
          };
        emit({ event: "pushed", runId, head });
        const change = {
          repo: request.repo.slug,
          ref,
          baseRef: request.repo.baseRef,
          baseSha: request.repo.baseSha,
          headSha: head,
        };
        return {
          kind: "submitted",
          artifacts: [
            { name: "change", type: "git/change", hash: gitChangeHash(change), git: change },
            ...(review && config.reviewReply
              ? [
                  {
                    ...review,
                    hash: await ctx.blobs.put(config.reviewReply, "text/markdown"),
                    sizeBytes: Buffer.byteLength(config.reviewReply),
                  },
                ]
              : []),
          ],
          usage,
          summary: `Changed ${runId}.`,
        };
      } catch (error) {
        return {
          kind: "failed",
          error: { code: "agent_failed", message: (error as Error).message },
          retryable: true,
          usage,
        };
      } finally {
        clearInterval(beat);
        await rm(work, { recursive: true, force: true });
      }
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
      : { coordinator: { transport: "unix" as const, socketPath: config.socket } }),
    pools: ["workers"],
    capacity: 2,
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
    // MCP runs only in a Docker sandbox behind the egress gateway (P2-R3d M6).
    providers: config.mcp ? ["docker"] : ["local"],
    ...(config.mcp ? { mcp: true } : {}),
    claimWaitMs: 2000,
    retryMs: 200,
  },
);
process.exit();
