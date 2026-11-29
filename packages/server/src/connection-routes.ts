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
 * Solo loopback treats the caller as the owner and uses the bot for both scopes. Browser
 * callbacks listen on the coordinator's loopback, so tailnet callers use the device flow.
 * A replica never mounts a working connection service.
 */

import { type Broker, type GrantKey, grantId, type UpstreamResource } from "@agentrail/broker";
import {
  type ConnectionHost,
  connectionHandler,
  type Provider,
} from "@agentrail/broker/connections";
import {
  type AccessAction,
  type AccessError,
  type ConnectionsResponse,
  type ConnectionView,
  TEAM_API_ROUTES,
} from "@agentrail/contracts";
import type { Context, Hono } from "hono";
import { type Caller, denied, type ServerEnv } from "./team.ts";

export interface ConnectionsOptions {
  /**
   * The connection runtime (P2-30's wiring): the configured servers, the OAuth transport, the
   * client key, the registration directory and `brokerFor`. The server supplies `authorize`.
   */
  host: Omit<ConnectionHost, "authorize" | "solo">;
  /** The running broker, whose grants `connections` reports. */
  broker: Pick<Broker, "preflight"> & {
    /** Grant metadata, when the broker backend retains its connection time (RFC 3339). */
    connectedAt?(key: GrantKey): Promise<string | undefined>;
  };
  /** The subject team connections are stored under: the factory's bot (`bot:<team>`). */
  teamSubject: `bot:${string}`;
  /** Told after a grant is stored, so blocked runs re-check (`engine.connectionsChanged()`). */
  changed?(key: GrantKey): void;
}

type Helpers = {
  error(c: Context, status: number, message: string): Response;
  caller(c: Context<ServerEnv>): Caller | undefined;
  solo(c: Context<ServerEnv>): boolean;
  /** Whether the caller, against the directory as it stands now, may still do `action`. */
  stillMay(c: Context<ServerEnv>, caller: Caller, action: AccessAction): Promise<boolean>;
};

function browserAllowed(caller: Caller | undefined, solo: boolean): boolean {
  return solo || caller?.via === "owner_socket" || caller?.via === "owner_session";
}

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
  // Preflight exposes scopes only. Remember completed grants for the lifetime of this host.
  const grantTimes = new Map<string, string>();

  app.get(TEAM_API_ROUTES.connections, async (c) => {
    const caller = helpers.caller(c);
    const solo = helpers.solo(c);
    if (!options || (!caller && !solo)) return error(c, 404, "no connections in this mode");
    const servers: ConnectionsResponse["servers"] = [];
    const connections: ConnectionView[] = [];
    const own = solo ? options.teamSubject : `user:${caller?.actor.id}`;
    for (const [name, provider] of [...options.host.servers].sort(([a], [b]) =>
      a < b ? -1 : a > b ? 1 : 0,
    )) {
      servers.push({
        name,
        resource: provider.resource,
        scopes: [...provider.scopes],
        ...(provider.grant !== undefined && { grant: provider.grant }),
      });
      const ownScopes = await granted(options.broker, own, provider);
      const teamScopes = solo
        ? ownScopes
        : await granted(options.broker, options.teamSubject, provider);
      for (const [scope, scopes] of [
        ["own", ownScopes],
        ["team", teamScopes],
      ] as const) {
        const key: GrantKey = {
          issuer: provider.issuer,
          resource: provider.resource,
          subject: scope === "own" ? own : options.teamSubject,
        };
        if (scopes) {
          const connectedAt =
            (await options.broker.connectedAt?.(key)) ?? grantTimes.get(grantId(key));
          connections.push({
            server: name,
            resource: provider.resource,
            scope,
            scopes,
            ...(connectedAt && { connectedAt }),
          });
        } else grantTimes.delete(grantId(key));
      }
    }
    const flows: ConnectionsResponse["flows"] = browserAllowed(caller, solo)
      ? ["browser", "device"]
      : ["device"];
    return c.json({ servers, connections, flows } satisfies ConnectionsResponse);
  });

  app.post(TEAM_API_ROUTES.connect, async (c) => {
    const caller = helpers.caller(c);
    const solo = helpers.solo(c);
    if (!options || (!caller && !solo)) return error(c, 404, "no connections in this mode");
    const team = c.req.param("scope") === "team";
    const action: AccessAction = team ? "connections.manage" : "work_items.create";
    if (c.req.param("flow") === "browser" && !browserAllowed(caller, solo))
      return c.json(
        {
          ok: false,
          code: "flow_unavailable",
          error:
            "Browser sign-in works only on the coordinator's machine. The device flow works anywhere.",
        } satisfies AccessError,
        403,
      );
    if (caller && !caller.view.can(caller.actor, action)) return denied(c, "role_required", action);
    const subject = solo || team ? options.teamSubject : `user:${caller?.actor.id}`;
    const changed = options.changed;
    const handler = connectionHandler({
      ...options.host,
      solo,
      // Called once before the flow starts and again just before the grant is stored.
      async authorize(_request, permission) {
        if (permission !== action) return undefined;
        const allowed = solo || (caller && (await helpers.stillMay(c, caller, action)));
        return allowed ? subject : undefined;
      },
      async brokerFor(upstream: UpstreamResource) {
        const broker = await options.host.brokerFor(upstream);
        return {
          async connect(key, grant) {
            const result = await broker.connect(key, grant);
            grantTimes.set(grantId(key), new Date().toISOString());
            changed?.(key);
            return result;
          },
        };
      },
    });
    const response = await handler(c.req.raw);
    if (response.status === 403) return denied(c, "role_required", action);
    if (response.status === 404) return error(c, 404, "unknown MCP server");
    return response;
  });
}
