import { request } from "node:http";
import { setTimeout as delay } from "node:timers/promises";
import type { HarnessCapabilities, HarnessSession } from "@agentrail/harness";
import { type Sandbox, SandboxError, type SandboxProcess } from "@agentrail/sandbox";
import type {
  AgentStageRequest,
  GuidanceDelivery,
  LiveGuidance,
  LiveSession,
} from "@agentrail/workflow";
import { previewTarget } from "../../workflow/src/worker-preview.ts";

type GuidedTurn = { prompt: string; delivery: GuidanceDelivery[] };

export function liveGuidance(
  live: LiveSession | undefined,
  session: HarnessSession,
  capabilities: HarnessCapabilities,
  scrub: (message: string) => string = (message) => message,
) {
  const queue: LiveGuidance[] = [];
  let canResume = Boolean(session.sessionId);
  let active: { canFollow: boolean; requested?: string } | undefined;
  let pendingInterrupt: string | undefined;

  function interrupt() {
    if (
      !active?.canFollow ||
      pendingInterrupt ||
      !canResume ||
      !capabilities.turns.supportsInterrupt
    )
      return;
    const next = queue.find((guide) => guide.mode === "interrupt");
    if (!next) return;
    active.requested = pendingInterrupt = next.id;
    void session.interrupt().catch(() => {});
  }

  const unsubscribe = live?.onGuidance((guide) => {
    if (!capabilities.sessions.supportsResume) {
      live.delivered({ id: guide.id, outcome: "unsupported" });
      return;
    }
    queue.push(guide);
    interrupt();
  });

  return {
    begin(canFollow: boolean) {
      active = { canFollow };
      interrupt();
    },
    sessionStarted() {
      canResume = true;
      interrupt();
    },
    end() {
      const interrupted = active?.requested;
      active = undefined;
      return interrupted;
    },
    next(interrupted?: string): GuidedTurn | undefined {
      if (!queue.length) return undefined;
      if (!session.sessionId) {
        for (const guide of queue.splice(0))
          live?.delivered({ id: guide.id, outcome: "unsupported" });
        return undefined;
      }
      // Include everything through the last queued interrupt in its follow-up turn. If the active turn
      // finished naturally before the interrupt landed, its guidance still goes together.
      const through = queue.findLastIndex((guide) => guide.mode === "interrupt");
      const guides = queue.splice(0, Math.max(1, through + 1));
      pendingInterrupt = undefined;
      const messages = guides.map((guide) => {
        const name = (guide.fromName ?? guide.from.displayName ?? guide.from.id).replace(
          /[\r\n]/g,
          " ",
        );
        return scrub(
          `Guidance from ${name} (${guide.from.kind}), sent through the factory:\n${guide.message}`,
        );
      });
      return {
        prompt: [
          "# Live guidance",
          ...messages,
          "",
          "The stage's original rules, permissions and required outputs still apply.",
        ].join("\n"),
        delivery: guides.map((guide) => ({
          id: guide.id,
          outcome: guide.id === interrupted ? "interrupted" : "next_turn",
        })),
      };
    },
    delivered(deliveries: GuidanceDelivery[]) {
      for (const delivery of deliveries) live?.delivered(delivery);
    },
    close: () => unsubscribe?.(),
  };
}

type Preview = NonNullable<AgentStageRequest["runner"]["spec"]["preview"]>;
type PreviewHooks = LiveSession & {
  previewFailed?(port: number, detail: string): Promise<void>;
  closePreview?(): Promise<void>;
};

function ready(target: URL, path: string, signal: AbortSignal, method = "GET") {
  return new Promise<boolean>((resolve) => {
    const probe = request(
      {
        ...previewTarget(target),
        path,
        method,
        agent: false,
        signal: AbortSignal.any([signal, AbortSignal.timeout(2_000)]),
      },
      (response) => {
        response.destroy();
        resolve(true);
      },
    );
    probe.on("error", () => resolve(false));
    probe.end();
  });
}

async function drain(stream: AsyncIterable<Uint8Array>) {
  for await (const _ of stream) {
    /* the background server's output is not evidence */
  }
}

export function startPreview(options: {
  preview: Preview;
  sandbox: Sandbox;
  session: PreviewHooks;
  signal: AbortSignal;
  cwd: string;
  env: Readonly<Record<string, string>>;
  note(message: string): void;
}) {
  const { preview, sandbox, session, note } = options;
  const stop = new AbortController();
  const signal = AbortSignal.any([options.signal, stop.signal]);
  let command: SandboxProcess | undefined;

  async function fail(message: string) {
    if (signal.aborted) return;
    note(message);
    stop.abort();
    await session.previewFailed?.(preview.port, message);
  }

  async function run() {
    const target = await sandbox.expose(preview.port);
    if (preview.command) {
      command = await sandbox.exec(["/bin/sh", "-c", preview.command], {
        cwd: options.cwd,
        env: options.env,
        envMode: "replace",
      });
      if (signal.aborted) {
        await command.kill("SIGKILL");
        return;
      }
      void Promise.all([drain(command.stdout), drain(command.stderr)]).catch(() => {});
      void command.exit.then(() => fail("The preview command stopped.")).catch(() => {});
    }
    if (preview.ready_path) {
      const deadline = Date.now() + 60_000;
      while (!signal.aborted && !(await ready(target, preview.ready_path, signal))) {
        if (Date.now() >= deadline) {
          await fail("The preview readiness path did not answer.");
          return;
        }
        await delay(250, undefined, { signal });
      }
    }
    if (signal.aborted) return;
    const published = await session.preview?.(preview.port, target);
    if (published?.ok === false) {
      if (!signal.aborted) note(published.error.message);
      return;
    }
    if (!command) {
      // An agent can start its own server after the gate opens. Once the app has answered,
      // allow transient reloads before reporting a dead listener.
      let answered = !!preview.ready_path;
      let misses = 0;
      while (!signal.aborted) {
        await delay(2_000, undefined, { signal });
        if (await ready(target, preview.ready_path ?? "/", signal, "HEAD")) {
          answered = true;
          misses = 0;
        } else if (answered && ++misses >= 3) {
          await fail("The preview application stopped answering.");
          return;
        }
      }
    }
  }

  void run()
    .catch((error: unknown) =>
      fail(
        error instanceof SandboxError && error.code === "unsupported"
          ? "The sandbox provider could not expose the port, so the run has no preview."
          : "The sandbox preview could not start.",
      ),
    )
    .catch(() => {});
  return async () => {
    stop.abort();
    await session.closePreview?.();
  };
}
