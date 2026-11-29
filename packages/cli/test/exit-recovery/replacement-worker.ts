/** Synthetic replacement executor for a run ref that already has the lost worker's push. */
import { execFile } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { gitChangeHash } from "@agentrail/workflow";
import { startWorker } from "../../src/worker.ts";
import type { Recovery } from "./scenario.ts";

const exec = promisify(execFile);
const gitEnv = {
  PATH: process.env.PATH,
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_TERMINAL_PROMPT: "0",
};

export async function replacementWorker(trial: Recovery, firstHead: string) {
  const { dir, socket } = trial.h;
  const work = join(dir, "replacement");
  await mkdir(work);
  const git = async (cwd: string, signal: AbortSignal, ...args: string[]) =>
    (await exec("git", args, { cwd, signal, env: gitEnv, timeout: 20_000 })).stdout.trim();
  let head: string | undefined;
  const failures: string[] = [];
  const result = await startWorker(
    {
      coordinator: { transport: "unix", socketPath: socket },
      node: "worker-b",
      pools: ["workers"],
      capacity: 1,
      stateDir: join(dir, "worker-b"),
    },
    {
      cwd: dir,
      out: () => {},
      err: (message) => failures.push(message),
      stop: new Promise(() => {}),
      providers: ["local"],
      claimWaitMs: 2000,
      retryMs: 200,
      executor: ({ git: proxy }) => ({
        async run(request, { signal }) {
          const ref = request.pushRef;
          if (!ref) throw Error("The replacement was assigned no push ref");
          const { repo, runId, stage } = request;
          const session = await proxy.open({
            runId,
            stage,
            repo: repo.slug,
            upstream: repo.cloneUrl,
            pushRefs: [ref],
            credential: async () => ({
              ok: false,
              error: { code: "none", message: "the script has no forge credential" },
            }),
            expiresAt: 0,
            reach: "loopback",
          });
          if (!session.ok) throw Error(session.error.message);
          await git(work, signal, "clone", "-q", "--no-checkout", session.value.remoteUrl, ".");
          const branch = ref.slice("refs/heads/".length);
          await git(work, signal, "checkout", "-q", "--detach", `origin/${branch}`);
          if ((await git(work, signal, "rev-parse", "HEAD")) !== firstHead)
            throw Error("The replacement did not check out the first worker's push");
          await writeFile(join(work, "replacement.txt"), "Synthetic change by worker B.\n");
          await git(work, signal, "add", "replacement.txt");
          await git(
            work,
            signal,
            "-c",
            "user.name=Factory",
            "-c",
            "user.email=factory@example.test",
            "commit",
            "-qm",
            "Complete the replacement attempt",
          );
          const headSha = await git(work, signal, "rev-parse", "HEAD");
          await git(work, signal, "push", "-q", "origin", `HEAD:${ref}`);
          head = headSha;
          const change = {
            repo: repo.slug,
            ref,
            baseRef: repo.baseRef,
            baseSha: repo.baseSha,
            headSha,
          };
          return {
            kind: "submitted",
            artifacts: [
              { name: "change", type: "git/change", hash: gitChangeHash(change), git: change },
            ],
            usage: { costUsd: 0.01 },
          };
        },
      }),
    },
  );
  if (!result.ok) throw Error(result.message);
  return { head: () => head, close: result.started.close, failures };
}
