/** Synthetic process instrumentation using factory up's existing store and transport dependencies. */
import { readFileSync } from "node:fs";
import type { EventStore } from "@agentrail/store";
import { memorySecretStore } from "../../src/up-secrets.ts";

export type StorePoint = "before call" | "before receipt" | "after receipt";
export type Checkpoint = { target: string; point: StorePoint };
export type RecoveryOptions = {
  checkpoint?: Checkpoint | undefined;
  observe?: string;
  clockFile?: string | undefined;
  wallClockFile?: string | undefined;
  provider?:
    | {
        origin: string;
        routes: Record<string, string>;
        secrets: Record<string, string>;
        checkpoint?: { paths: string[]; point: "before call" | "before receipt" };
      }
    | undefined;
};

export function matchesEffect(key: string, target: string) {
  if (target === "issue_status") return /:issue-status:1:github\.comment@/.test(key);
  if (target === "issue_status_edit") return /:issue-status:2:github\.comment@/.test(key);
  if (target === "review_response") return /:review-response-[^:]+:\d+:github\.comment@/.test(key);
  return key.includes(`:${target}@`) && !/:(issue-status:|review-response-)/.test(key);
}

function announce(event: string, data: object) {
  process.stdout.write(`${JSON.stringify({ event, ...data })}\n`);
}

function park(checkpoint: Checkpoint, key?: string): Promise<never> {
  announce("recovery-checkpoint", { ...checkpoint, key });
  return new Promise(() => {});
}

export function recoveryRuntime(options: RecoveryOptions) {
  const { checkpoint, observe, clockFile, wallClockFile, provider } = options;
  const started = performance.now();
  const observed = new Set<string>();
  let monotonicOffset = 0;
  return {
    monotonic: clockFile
      ? () => {
          monotonicOffset = Number(readFileSync(clockFile, "utf8"));
          return started + monotonicOffset;
        }
      : undefined,
    now: wallClockFile ? () => Date.now() + Number(readFileSync(wallClockFile, "utf8")) : undefined,
    store(inner: EventStore): EventStore {
      if (!checkpoint && !observe) return inner;
      return {
        ...inner,
        async transaction(work) {
          let parkAfter: string | undefined;
          let dueKey: string | undefined;
          let offset: number | undefined;
          let attempted: string | undefined;
          const result = await inner.transaction((tx) =>
            work({
              ...tx,
              async deferEffect(key, due) {
                await tx.deferEffect(key, due);
                attempted = key;
                if (checkpoint?.point === "before call" && matchesEffect(key, checkpoint.target))
                  parkAfter = key;
              },
              async finish(kind, key) {
                if (checkpoint && kind === "effect" && matchesEffect(key, checkpoint.target)) {
                  if (checkpoint.point === "before receipt") await park(checkpoint, key);
                  if (checkpoint.point === "after receipt") parkAfter = key;
                }
                return tx.finish(kind, key);
              },
              ...(observe && tx.due
                ? {
                    async due(...args: Parameters<NonNullable<typeof tx.due>>) {
                      const rows = (await tx.due?.(...args)) ?? [];
                      for (const { key } of rows) {
                        if (matchesEffect(key, observe)) {
                          dueKey = key;
                          offset = monotonicOffset;
                        }
                      }
                      return rows;
                    },
                  }
                : {}),
            }),
          );
          const probe = `${dueKey}:${offset}`;
          if (dueKey && !observed.has(probe)) {
            observed.add(probe);
            announce("recovery-due", {
              key: dueKey,
              target: observe,
              offset,
              attempted: attempted === dueKey,
            });
          }
          if (checkpoint && parkAfter) await park(checkpoint, parkAfter);
          return result;
        },
      };
    },
    agents: provider && {
      secrets: memorySecretStore(provider.secrets),
      slackWebSocket: (url: string) => new WebSocket(url) as never,
      async transport(url: URL, init: RequestInit) {
        const prefix = provider.routes[url.hostname];
        if (prefix === undefined) throw new Error(`unexpected outbound host ${url.hostname}`);
        const path = `${prefix}${url.pathname}`;
        const stop = provider.checkpoint;
        if (stop?.paths.includes(path) && stop.point === "before call") {
          await park({ target: path, point: stop.point });
        }
        const response = await fetch(`${provider.origin}${path}${url.search}`, init);
        if (stop?.paths.includes(path) && stop.point === "before receipt") {
          await response.arrayBuffer();
          await park({ target: path, point: stop.point });
        }
        return response;
      },
    },
  };
}
