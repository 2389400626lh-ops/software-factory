/**
 * Synthetic connections demo data, in the API's own shapes (`ConnectionsResponse`,
 * `ConnectEvent` in `packages/contracts/src/api.ts`), following P2-29's connect handler
 * (`packages/broker/src/oauth-handler.ts`): a prompt with the link to open (and, in the device
 * flow, the code to enter), then `connected` or `error`.
 *
 * Fake data only: the servers, links and codes are made up, under `example.test`.
 */
import type { ConnectEvent, ConnectionsResponse, ConnectionView } from "@agentrail/contracts";
import type { ConnectRequest } from "../client.ts";

/** Linear uses each requester's own grant; the others the team's (`grant` absent means `team`). */
export const DEMO_SERVERS: ConnectionsResponse["servers"] = [
  { name: "github", resource: "https://mcp.github.example.test/", scopes: ["repo", "read:org"] },
  {
    name: "linear",
    resource: "https://mcp.linear.example.test/sse",
    scopes: ["read", "write"],
    grant: "requester",
  },
  { name: "sentry", resource: "https://mcp.sentry.example.test/mcp", scopes: ["event:read"] },
];

export type DemoConnections = {
  /** The servers, and `userId`'s own connections and the team's */
  list(userId: string): ConnectionsResponse;
  has(server: string): boolean;
  /** Whether the viewer may use this flow (the server answers 403 for `browser` otherwise) */
  allows(flow: ConnectRequest["flow"]): boolean;
  /** What the server streams for this attempt, in order (the last is `connected` or `error`) */
  script(request: ConnectRequest): ConnectEvent[];
  /** Stores the grant the attempt ends with */
  grant(request: ConnectRequest, userId: string): void;
};

export type DemoConnectionsOptions = {
  /**
   * The flows the viewer may use (`ConnectionsResponse.flows`). Default: both, as on the
   * factory's own machine; `["device"]` is a teammate's browser elsewhere on the tailnet.
   */
  flows?: ConnectRequest["flow"][];
};

export function createDemoConnections(
  _now: () => number,
  options: DemoConnectionsOptions = {},
): DemoConnections {
  const flows = options.flows ?? ["browser", "device"];
  // Phase 2 omits connectedAt because the broker vault stores no grant timestamp.
  const team = new Map<string, ConnectionView>([
    [
      "github",
      {
        server: "github",
        resource: "https://mcp.github.example.test/",
        scope: "team",
        scopes: ["repo", "read:org"],
      },
    ],
  ]);
  const own = new Map<string, Map<string, ConnectionView>>([
    [
      "u_avery",
      new Map([
        [
          "linear",
          {
            server: "linear",
            resource: "https://mcp.linear.example.test/sse",
            scope: "own",
            scopes: ["read", "write"],
          },
        ],
      ]),
    ],
  ]);
  const server = (name: string) => DEMO_SERVERS.find((s) => s.name === name);
  return {
    list(userId) {
      return {
        servers: DEMO_SERVERS.map((s) => ({ ...s, scopes: [...s.scopes] })),
        connections: [...(own.get(userId)?.values() ?? []), ...team.values()],
        flows: [...flows],
      };
    },
    has: (name) => server(name) !== undefined,
    allows: (flow) => flows.includes(flow),
    script(request) {
      const prompt: ConnectEvent =
        request.flow === "device"
          ? { prompt: { url: "https://auth.example.test/device", userCode: "WDJB-MJHT" } }
          : {
              prompt: {
                url: `https://auth.example.test/authorize?client=factory&server=${encodeURIComponent(request.server)}`,
              },
            };
      return [prompt, { connected: true }];
    },
    grant(request, userId) {
      const s = server(request.server);
      if (!s) return;
      const view: ConnectionView = {
        server: s.name,
        resource: s.resource,
        scope: request.scope,
        scopes: [...s.scopes],
      };
      if (request.scope === "team") team.set(s.name, view);
      else {
        const mine = own.get(userId) ?? new Map<string, ConnectionView>();
        mine.set(s.name, view);
        own.set(userId, mine);
      }
    },
  };
}
