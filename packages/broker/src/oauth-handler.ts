import { jsonResponse } from "./oauth.ts";
import { clientMetadataDocument, fail, type Provider } from "./oauth-discovery.ts";
import { type ConnectRuntime, connectOAuth } from "./oauth-onboarding.ts";

export interface ConnectionHost extends Omit<ConnectRuntime, "prompt" | "signal"> {
  servers: ReadonlyMap<string, Provider>;
  /** On the solo owner's loopback listener, both scopes use the team bot. */
  solo?: boolean;
  /** Resolve from the authenticated request at the coordinator. Refuse with undefined.
   * For a personal connection return the caller's own user subject. For a team
   * connection return its configured bot subject. Re-read privileges at commit. */
  authorize(
    request: Request,
    permission: "work_items.create" | "connections.manage",
  ): Promise<string | undefined>;
}

/** Where the coordinator's API serves `connectionHandler`: `TEAM_API_ROUTES.connect`. */
export const CONNECT_ROUTE =
  /^\/api\/v0\/connections\/([a-z][a-z0-9-]{0,62})\/(own|team)\/(browser|device)$/;

/**
 * POST `TEAM_API_ROUTES.connect` (`/api/v0/connections/:server/:scope/:flow`), mounted by the
 * coordinator's server behind its authentication (P2-38). Publish GET metadata at clientUrl.
 */
export function connectionHandler(host: ConnectionHost) {
  return async (req: Request): Promise<Response> => {
    if (req.method === "GET" && req.url === host.clientUrl)
      return jsonResponse(200, clientMetadataDocument(host.clientUrl, host.key));
    const match = CONNECT_ROUTE.exec(new URL(req.url).pathname);
    if (req.method !== "POST" || !match) return jsonResponse(404, { error: "not_found" });
    const team = match[2] === "team";
    const permission = team ? "connections.manage" : "work_items.create";
    const subject = await host.authorize(req, permission);
    if (!subject?.startsWith(team || host.solo ? "bot:" : "user:"))
      return jsonResponse(403, { error: "forbidden" });
    const config = host.servers.get(match[1] as string);
    if (!config) return jsonResponse(404, { error: "unknown_server" });
    const abort = new AbortController();
    const signal = AbortSignal.any([req.signal, abort.signal]);
    const encoder = new TextEncoder();
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        function send(event: unknown) {
          if (!signal.aborted) controller.enqueue(encoder.encode(`${JSON.stringify(event)}\n`));
        }
        void connectOAuth(config, subject, match[3] === "device", {
          ...host,
          signal,
          prompt: (prompt) => send({ prompt }),
          async brokerFor(upstream) {
            const broker = await host.brokerFor(upstream);
            if ((await host.authorize(req, permission)) !== subject)
              fail("Connection permission revoked");
            return broker;
          },
        })
          .then((result) => {
            if (signal.aborted) {
              controller.error(signal.reason);
              return;
            }
            send(result.ok ? { connected: true } : { error: result.error });
            controller.close();
          })
          .catch(() => controller.error(new Error("Connection stream failed")));
      },
      cancel() {
        abort.abort();
      },
    });
    return new Response(stream, {
      headers: { "content-type": "application/x-ndjson", "cache-control": "no-store" },
    });
  };
}

export type { Provider } from "./oauth-discovery.ts";
