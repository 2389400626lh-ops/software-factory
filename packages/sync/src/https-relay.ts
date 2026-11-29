import { errorResponse, parseJson, syncError } from "./codec.ts";
import { type PeerAuthenticator, type SyncRoutes, WORKER_ROUTES } from "./contract.ts";
import { httpsOrigin, httpsReauthenticate } from "./https.ts";
import { type WorkerRoutesService, workerRoutes } from "./worker-routes.ts";

export type RelayBinding = { node: string; key: string };
export type HttpsRelayAccess = { origin: string; grantId: string };
/** Authenticated hello and the current grant are required again at long-poll handover. */
export function httpsWorkerRoutes(options: {
  origin: string;
  ready: () => Promise<boolean>;
  authenticator: PeerAuthenticator;
  service: WorkerRoutesService;
  remaining: (id: string, device: RelayBinding) => Promise<number>;
}): SyncRoutes {
  const origin = httpsOrigin(options.origin);
  const capable = new Map<string, string>();
  const again = httpsReauthenticate(options.authenticator);
  const refused = {
    ok: false,
    error: { code: "unavailable", message: "HTTPS relay grant unavailable" },
  } as const;
  const routes = workerRoutes(
    {
      ...options.service,
      async claim(worker, claim, signal) {
        const key = capable.get(worker);
        if (!key || !(await options.ready())) return refused;
        const result = await options.service.claim(worker, claim, signal);
        if (!result.ok || !result.value) return result;
        const start = performance.now();
        const assignment = result.value,
          grantId = `dp:${assignment.lease.leaseId}`;
        const current = await options.authenticator.authenticate({
          transport: "https",
          declaredNode: worker,
          key,
        });
        const relayMs = await options.remaining(grantId, { node: worker, key });
        const remainingMs =
          Math.min(assignment.lease.remainingMs, relayMs) - Math.ceil(performance.now() - start);
        if (
          !current.ok ||
          !current.value.roles.includes("worker") ||
          !Number.isSafeInteger(relayMs) ||
          remainingMs <= 0 ||
          capable.get(worker) !== key ||
          signal.aborted
        ) {
          await options.service.release(worker, assignment.lease.fence, "shutdown");
          return refused;
        }
        return {
          ok: true,
          value: {
            ...assignment,
            lease: { ...assignment.lease, remainingMs },
            access: { ...assignment.access, httpsRelay: { origin, grantId } },
          },
        };
      },
    },
    {
      reauthenticate: async (peer, call) => {
        if (capable.get(peer.node) !== peer.key || !(await options.ready()))
          return { ok: false, error: syncError("unavailable", "HTTPS worker relay unavailable") };
        return again(peer, call);
      },
    },
  );
  const unavailable = () =>
    errorResponse(syncError("unavailable", "HTTPS relay grant unavailable"));
  return {
    prefix: routes.prefix,
    async handle(peer, request) {
      if (request.path.includes("?"))
        return errorResponse(syncError("invalid", "Unexpected worker query"));
      if (peer.transport !== "https" || !peer.roles.includes("worker"))
        return errorResponse(syncError("forbidden", "Enrolled worker required"));
      if (request.path === WORKER_ROUTES.hello) {
        capable.delete(peer.node);
        const input = parseJson(request.body)?.value;
        if (
          !input ||
          typeof input !== "object" ||
          !("hello" in input) ||
          !input.hello ||
          typeof input.hello !== "object" ||
          !("httpsRelay" in input.hello) ||
          input.hello.httpsRelay !== 1 ||
          "tags" in input.hello ||
          !(await options.ready())
        )
          return unavailable();
        const response = await routes.handle(peer, request);
        if (response.status === 200) capable.set(peer.node, peer.key);
        return response;
      }
      if (request.path === WORKER_ROUTES.claim && capable.get(peer.node) !== peer.key)
        return unavailable();
      return routes.handle(peer, request);
    },
  };
}
