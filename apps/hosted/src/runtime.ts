import type { ApprovalChannel } from "@agentrail/contracts";
import type { Notifier } from "@agentrail/notify";
import { coreSource, createApp } from "@agentrail/server";
import { coordinator } from "./coordinator.ts";
import { workflows } from "./events.ts";
import { type Mode, pooledExecutor, simulatedExecutor } from "./executor.ts";
import type { HostedOptions } from "./index.ts";
import type { User, Workspace } from "./model.ts";
import { hostedSinks } from "./placement.ts";
import type { openStorage } from "./storage.ts";
export async function runtime(
  w: Workspace,
  storage: Awaited<ReturnType<typeof openStorage>>,
  getWorkspace: () => Promise<Workspace>,
  options: HostedOptions,
  mode: Mode,
  delay: number,
  version: string,
  notifier?: Notifier,
  directory?: import("./scim.ts").HostedDirectory,
  sinks = hostedSinks(options.placement),
) {
  const scope = { tenantId: w.tenantId, teamId: w.teamId },
    store = await storage.open(scope);
  try {
    const blobs = storage.blobs(scope),
      source = await coreSource(store, { pollMs: storage.mode === "postgres" ? 1000 : 0 });
    const adapter =
      options.executor ??
      (mode === "simulated"
        ? simulatedExecutor()
        : (mode === "e2b" || mode === "vercel") && options.poolDriver
          ? pooledExecutor(mode, sinks.store(scope, storage.catalog), scope, options.poolDriver)
          : undefined);
    const worker = coordinator(
      store,
      source,
      blobs,
      getWorkspace,
      adapter,
      mode,
      delay,
      notifier,
      directory,
    );
    const clients = new Map<string, ReturnType<typeof createApp>>();
    await worker.resume();
    return {
      claim: worker.claim,
      report: worker.report,
      async receipt(forge: string, deliveryId: string) {
        await source.append([
          {
            key: `hosted-hook/${deliveryId}`,
            type: "intake.event_received",
            typeVersion: 1,
            stream: "intake:hooks",
            actor: { kind: "system", component: "intake" },
            payload: {
              deliveryId,
              sourceType: `${forge}.webhook`,
              outcome: "ignored",
              reason: "no_matching_workflow",
            },
          },
        ]);
      },
      forward(req: Request, u: User, channel: ApprovalChannel = "web") {
        const key = `${u.id}:${channel}`;
        let app = clients.get(key);
        if (!app) {
          app = createApp({
            version,
            actionChannel: channel,
            port: () => 7347,
            source,
            me: { kind: "user", id: u.id, displayName: u.name },
            blobs,
            coordinator: worker.api,
            workflows: () => workflows,
          });
          clients.set(key, app);
        }
        const internal = "http://127.0.0.1:7347",
          url = new URL(req.url),
          headers = new Headers({ host: "127.0.0.1:7347", origin: internal });
        for (const k of [
          "content-type",
          "content-length",
          "idempotency-key",
          "last-event-id",
          "accept",
        ]) {
          const v = req.headers.get(k);
          if (v !== null) headers.set(k, v);
        }
        const forwarded = new Request(internal + url.pathname + url.search, req);
        return app.fetch(new Request(forwarded, { headers }));
      },
      async close() {
        for (const app of clients.values()) app.closeStreams();
        await worker.close();
        await source.close();
        await store.close();
      },
    };
  } catch (err) {
    await store.close();
    throw err;
  }
}
