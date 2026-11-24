import type { Sandbox } from "@agentrail/sandbox";
import type { ProcessRunner, ProcessSignal } from "./process.ts";

export function sandboxProcessRunner(sandbox: Sandbox): ProcessRunner {
  return {
    async spawn(spec) {
      try {
        const process = await sandbox.exec([spec.command, ...spec.args], {
          cwd: spec.cwd,
          env: spec.env,
          envMode: "replace",
          ...(spec.stdin !== undefined ? { stdin: spec.stdin } : {}),
        });
        return {
          ok: true,
          process: {
            stdout: process.stdout,
            stderr: process.stderr,
            exit: process.exit.then(
              ({ code }) => ({ code, signal: null }),
              () => ({ code: null, signal: null }),
            ),
            kill(signal: ProcessSignal) {
              // Each request starts immediately so the driver can escalate
              // while an earlier call to SandboxProcess.kill awaits exit.
              void (async () => {
                try {
                  await process.kill(signal);
                } catch {
                  // The driver bounds its wait and can escalate on schedule.
                }
              })();
            },
          },
        };
      } catch (error) {
        return {
          ok: false,
          error: { message: error instanceof Error ? error.message : String(error) },
        };
      }
    },
  };
}
