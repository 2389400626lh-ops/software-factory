/**
 * `TEAM_API_ROUTES.connect` and `connections` (P2-38): P2-29's `connectionHandler`, mounted behind
 * the team middleware, and the broker's grants as the caller may see them.
 *
 * - `connect` is for any authenticated caller, on the owner socket (`factory connect`) and over
 *   the tailnet or a `factory login` session (the web app's Connect). Connecting for yourself
 *   (`own`) takes `work_items.create` and stores the grant under `user:<your id>`; for the team
 *   (`team`) it takes `connections.manage` and stores it under the team's bot subject. The
 *   handler asks again, against the live directory, just before it stores the grant, so a role
 *   revoked while the person was in the browser stores nothing.
 * - `connections` (`read`) lists the configured servers and the caller's own and the team's
 *   connections, never anyone else's own.
 *
 * Both answer 404 in solo mode and on a replica: neither has a broker to hold grants.
 */
import {
  type AccessAction,
  type ConnectionsResponse,
  type ConnectionView,
  TEAM_API_ROUTES,
} from "@agentrail/contracts";
import type { Context, Hono } from "hono";
import type { Broker } from "../../broker/src/broker.ts";
import type { Provider } from "../../broker/src/oauth-discovery.ts";
import { type ConnectionHost, connectionHandler } from "../../broker/src/oauth-handler.ts";
import type { UpstreamResource } from "../../broker/src/upstream.ts";
import type { GrantKey } from "../../broker/src/vault.ts";
import { type Caller, denied, type ServerEnv } from "./team.ts";

export interface ConnectionsOptions {
  /**
   * The connection runtime (P2-30's wiring): the configured servers, the OAuth transport, the
   * client key, the registration directory and `brokerFor`. The server supplies `authorize`.
   */
  host: Omit<ConnectionHost, "authorize">;
  /** The running broker, whose grants `connections` reports. */
  broker: Pick<Broker, "preflight">;
  /** The subject team connections are stored under: the factory's bot (`bot:<team>`). */
  teamSubject: `bot:${string}`;
  /** Told after a grant is stored, so blocked runs re-check (`engine.connectionsChanged()`). */
  changed?(key: GrantKey): void;
}

type Helpers = {
  error(c: Context, status: number, message: string): Response;
  caller(c: Context<ServerEnv>): Caller | undefined;
  /** Whether the caller, against the directory as it stands now, may still do `action`. */
  stillMay(c: Context<ServerEnv>, caller: Caller, action: AccessAction): Promise<boolean>;
};

/** The grant's scopes among those configured, or undefined when there is no grant. */
async function granted(
  broker: Pick<Broker, "preflight">,
  subject: string,
  provider: Provider,
): Promise<string[] | undefined> {
  const [missing] = await broker.preflight(subject, [
    { resource: provider.resource, scopes: provider.scopes },
  ]);
  if (!missing) return [...provider.scopes];
  if (missing.reason !== "insufficient_scope") return undefined;
  const lacking = new Set(missing.missingScopes ?? []);
  return provider.scopes.filter((scope) => !lacking.has(scope));
}

export function connectionRoutes(
  app: Hono<ServerEnv>,
  options: ConnectionsOptions | undefined,
  helpers: Helpers,
) {
  const { error } = helpers;

  app.get(TEAM_API_ROUTES.connections, async (c) => {
    const caller = helpers.caller(c);
    if (!options || !caller) return error(c, 404, "no connections in this mode");
    const servers: ConnectionsResponse["servers"] = [];
    const connections: ConnectionView[] = [];
    const own = `user:${caller.actor.id}`;
    for (const [name, provider] of [...options.host.servers].sort(([a], [b]) =>
      a < b ? -1 : a > b ? 1 : 0,
    )) {
      servers.push({ name, resource: provider.resource, scopes: [...provider.scopes] });
      for (const [scope, subject] of [
        ["own", own],
        ["team", options.teamSubject],
      ] as const) {
        const scopes = await granted(options.broker, subject, provider);
        if (scopes) connections.push({ server: name, resource: provider.resource, scope, scopes });
      }
    }
    return c.json({ servers, connections } satisfies ConnectionsResponse);
  });

  app.post(TEAM_API_ROUTES.connect, async (c) => {
    const caller = helpers.caller(c);
    if (!options || !caller) return error(c, 404, "no connections in this mode");
    const team = c.req.param("scope") === "team";
    const action: AccessAction = team ? "connections.manage" : "work_items.create";
    if (!caller.view.can(caller.actor, action)) return denied(c, "role_required", action);
    const subject = team ? options.teamSubject : `user:${caller.actor.id}`;
    const changed = options.changed;
    const handler = connectionHandler({
      ...options.host,
      // Called once before the flow starts and again just before the grant is stored.
      async authorize(_request, permission) {
        if (permission !== action) return undefined;
        return (await helpers.stillMay(c, caller, action)) ? subject : undefined;
      },
      ...(changed
        ? {
            async brokerFor(upstream: UpstreamResource) {
              const broker = await options.host.brokerFor(upstream);
              return {
                async connect(key, grant) {
                  const result = await broker.connect(key, grant);
                  changed(key);
                  return result;
                },
              };
            },
          }
        : {}),
    });
    const response = await handler(c.req.raw);
    if (response.status === 403) return denied(c, "role_required", action);
    if (response.status === 404) return error(c, 404, "unknown MCP server");
    return response;
  });
}
