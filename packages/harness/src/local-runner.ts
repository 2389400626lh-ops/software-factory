/**
 * A `ProcessRunner` that runs processes on this machine, with no isolation.
 * For tests and the fake harness only. Real runs go through a sandbox from
 * `packages/sandbox` (P0-06), whose local-process adapter replaces this.
 *
 * Uses `node:child_process`, which Bun implements, so it runs on both.
 */

import { spawn } from "node:child_process";
import type {
  ProcessExit,
  ProcessRunner,
  ProcessSignal,
  RunningProcess,
  SpawnResult,
  SpawnSpec,
} from "./process.ts";

export function createLocalProcessRunner(): ProcessRunner {
  return {
    spawn(spec: SpawnSpec): Promise<SpawnResult> {
      return new Promise((resolve) => {
        let child: ReturnType<typeof spawn>;
        try {
          child = spawn(spec.command, [...spec.args], {
            cwd: spec.cwd,
            env: { ...spec.env },
            stdio: ["pipe", "pipe", "pipe"],
          });
        } catch (error) {
          resolve({ ok: false, error: { message: errorMessage(error) } });
          return;
        }

        let exited = false;
        const exit = new Promise<ProcessExit>((resolveExit) => {
          child.once("close", (code, signal) => {
            exited = true;
            resolveExit({ code, signal });
          });
        });

        child.once("error", (error) => {
          if (child.pid === undefined) {
            resolve({ ok: false, error: { message: errorMessage(error) } });
          }
        });
        child.once("spawn", () => {
          const stdin = child.stdin;
          if (stdin) {
            stdin.on("error", () => {});
            if (spec.stdin !== undefined) stdin.end(spec.stdin);
            else if (!spec.interactiveStdin) stdin.end();
          }
          const running: RunningProcess = {
            ...(child.pid === undefined ? {} : { pid: child.pid }),
            ...(spec.interactiveStdin && stdin
              ? {
                  writeStdin: (line: string) =>
                    new Promise<void>((resolve, reject) =>
                      stdin.write(line, (err) => (err ? reject(err) : resolve())),
                    ),
                }
              : {}),
            stdout: chunks(child.stdout),
            stderr: chunks(child.stderr),
            exit,
            kill(signal: ProcessSignal) {
              if (exited) return;
              try {
                child.kill(signal);
              } catch {
                // The process may have exited between the check and the call.
              }
            },
          };
          resolve({ ok: true, process: running });
        });
      });
    },
  };
}

async function* chunks(
  stream: NodeJS.ReadableStream | null | undefined,
): AsyncIterable<Uint8Array> {
  if (!stream) return;
  for await (const chunk of stream) {
    yield typeof chunk === "string" ? new TextEncoder().encode(chunk) : (chunk as Uint8Array);
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
