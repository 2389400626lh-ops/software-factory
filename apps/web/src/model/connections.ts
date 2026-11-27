/**
 * Connections (P2-29's broker, served by P2-38): the MCP servers this factory can connect, and
 * whether the viewer and the team hold a grant for each. Who may connect what follows the
 * `connect` route: your own needs `work_items.create`, the team's `connections.manage`. A replica
 * connects nothing: the broker is on the coordinator.
 *
 * Solo mode (P2-F57, over P2-F47's routes): the caller on loopback is the owner, and `own` and
 * `team` are one grant, the team bot's, which every run on this machine uses. So solo connects
 * with `team` only, and offers no choice.
 *
 * `connect`'s answer is NDJSON: one `ConnectEvent` per line, the last `connected` or `error`.
 * `readConnectStream` reads it; the link it hands on is checked first, because the person opens
 * it. Pure but for the stream it is handed.
 */
import type {
  ConnectEvent,
  ConnectionsResponse,
  ConnectionView,
  NodeView,
} from "@agentrail/contracts";
import { BROWSER_FLOW_REFUSED, type ConnectPrompt, type ConnectRequest } from "../data/client.ts";
import { isReplica, may, type Viewer } from "./access.ts";
import type { BlockedInfo } from "./types.ts";

export type ServerRow = {
  name: string;
  resource: string;
  scopes: string[];
  /** Whose grant runs use there (`servers[].grant`; absent: the team's). None if unconfigured */
  grant?: Grant;
  /** The viewer's own grant, if any */
  own?: ConnectionView;
  /** The team's grant, if any */
  team?: ConnectionView;
};

/** One row per configured server, with the viewer's and the team's grants; servers by name. */
export function serverRows(r: ConnectionsResponse): ServerRow[] {
  const rows = new Map<string, ServerRow>();
  for (const s of r.servers)
    rows.set(s.name, {
      name: s.name,
      resource: s.resource,
      scopes: [...s.scopes],
      grant: s.grant ?? "team",
    });
  for (const c of r.connections) {
    // A grant for a server no longer configured still shows, so nobody thinks it gone
    const row = rows.get(c.server) ?? { name: c.server, resource: c.resource, scopes: [] };
    if (c.scope === "own") row.own = c;
    else row.team = c;
    rows.set(c.server, row);
  }
  return [...rows.values()].sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * May the viewer connect a server with this scope, on this node? In solo mode the owner connects
 * with `team` only: the grant this machine's runs use.
 */
export function mayConnect(
  viewer: Viewer,
  node: NodeView | undefined,
  scope: ConnectRequest["scope"],
): boolean {
  if (viewer.mode === "solo") return scope === "team";
  if (isReplica(node)) return false;
  return may(viewer, scope === "team" ? "connections.manage" : "work_items.create");
}

/** Why the viewer can't connect with this scope (a role), in a person's words. */
export const whyNotConnect = (scope: ConnectRequest["scope"]): string =>
  scope === "team"
    ? "Connecting a server for the whole team needs the admin role"
    : "Connecting a server needs the requester role";

export type Scope = ConnectRequest["scope"];
export type Flow = ConnectRequest["flow"];
/** Whose grant a run uses on a server (`McpServer.grant`): the team's, or its requester's own. */
export type Grant = "team" | "requester";

/**
 * Whose connection a `needs_connection` block asks for, from the block's structured
 * `connectionScope` (Wave 3b), never from its sentence. The contract reads an absent scope as the
 * team's: before Wave 3b every run used the team's grant. Undefined for any other block.
 */
export function neededScope(
  blocked: Pick<BlockedInfo, "reason" | "connection" | "connectionScope"> | undefined,
): Scope | undefined {
  if (blocked?.reason !== "needs_connection" || !blocked.connection) return undefined;
  return blocked.connectionScope ?? "team";
}

/**
 * The connect flows this viewer may use (`ConnectionsResponse.flows`, Wave 3b): `browser` only on
 * the factory's own machine. An answer without the list is from before Wave 3b: both. Before the
 * answer arrives, only the device flow, which works from anywhere.
 */
export function connectFlows(r: ConnectionsResponse | undefined): Flow[] {
  if (!r) return ["device"];
  const listed = r.flows ?? ["browser", "device"];
  return (["browser", "device"] as const).filter((f) => listed.includes(f));
}

/** Whose grant runs use on `server` (`servers[].grant`, absent: the team's); undefined if unknown. */
export function serverGrant(r: ConnectionsResponse | undefined, server: string): Grant | undefined {
  const s = r?.servers.find((x) => x.name === server);
  return s ? (s.grant ?? "team") : undefined;
}

export type ConnectContext = {
  server: string;
  /** The scope the person is about to connect */
  scope: Scope;
  /** Whose grant the blocked run needs, when the flow opened for one */
  need?: Scope | undefined;
  /** Whose grant runs use on this server, when the list has loaded */
  grant?: Grant | undefined;
  /** False when the run needs its requester's own grant and the viewer isn't that requester */
  isRequester?: boolean | undefined;
  /** Solo mode: one grant, which every run on this machine uses; whose it is doesn't matter */
  solo?: boolean | undefined;
};

/**
 * What connecting with `scope` does for runs, honestly (P2-R3c H2): an own grant never unblocks a
 * run that uses the team's, and the team's never one that uses its requester's own.
 */
export function connectNote(c: ConnectContext): string {
  const { server, scope, need, grant } = c;
  if (c.solo)
    return need === undefined
      ? `This connects ${server} on this machine: its runs use this connection.`
      : `This run is waiting for ${server}. Connect it here: this machine's runs use this connection.`;
  if (need === "team" && scope === "own")
    return `This run needs the team's ${server} connection. Connecting it for yourself won't unblock it.`;
  if (need === "own" && scope === "team")
    return `This run uses its requester's own ${server} connection, not the team's. Connecting it for the team won't unblock it.`;
  if (need === "own" && c.isRequester === false)
    return `This run uses its requester's own ${server} connection. Only they can make it: connecting it for yourself won't unblock this run.`;
  if (need === "own" && c.isRequester === undefined)
    return `This run uses its requester's own ${server} connection: connecting it for yourself unblocks it if the run is yours.`;
  if (scope === "own") {
    if (grant === "team")
      return `Runs on this factory use the team's ${server} connection. Connecting it for yourself doesn't unblock a run; an admin connects it for the team.`;
    if (grant === "requester")
      return `This connects ${server} for you. Runs you ask for use your own grant.`;
    return `This connects ${server} for you.`;
  }
  if (grant === "requester")
    return `Runs on this factory use their requester's own ${server} connection. The team's is used only for runs whose requester isn't a person in the directory.`;
  if (grant === "team")
    return `This connects ${server} for the whole team: every run uses the team's grant.`;
  return `This connects ${server} for the whole team.`;
}

/** What a finished connection means for the run it was made for. */
export function connectedText(c: ConnectContext): string {
  if (c.solo) {
    const made = `${c.server} is connected. This machine's runs use it.`;
    return c.need === undefined ? made : `${made} The run continues once the factory checks again.`;
  }
  const made = `${c.server} is connected ${c.scope === "team" ? "for the team" : "for you"}.`;
  if (c.need === undefined) return made;
  if (c.need !== c.scope || (c.need === "own" && c.isRequester === false))
    return `${made} This run needs ${c.need === "team" ? "the team's" : "its requester's own"} connection, so it stays blocked.`;
  if (c.need === "own" && c.isRequester === undefined)
    return `${made} If the run is yours, it continues once the factory checks again.`;
  return `${made} The run continues once the factory checks again.`;
}

/**
 * What follows a finished connect attempt: connected; a browser sign-in the factory refused here
 * (`BROWSER_FLOW_REFUSED`, 403 off the coordinator host) goes on with the device flow; anything
 * else failed, with its sentence.
 */
export function afterAttempt(
  flow: Flow,
  r: { ok: true } | { ok: false; error: string },
): { at: "connected" } | { at: "fallback"; flow: "device" } | { at: "failed"; error: string } {
  if (r.ok) return { at: "connected" };
  if (flow === "browser" && r.error === BROWSER_FLOW_REFUSED)
    return { at: "fallback", flow: "device" };
  return { at: "failed", error: r.error };
}

/** A server name `connect` accepts (P2-29's route): lower-case, starting with a letter. */
export const SERVER_NAME = /^[a-z][a-z0-9-]{0,62}$/;

/**
 * The link the server sent, if a person may safely open it: `https:`, or `http:` on loopback (a
 * local authorization server). Anything else (`javascript:`, `data:`, a typo) is refused.
 */
export function safeLink(url: string): string | undefined {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return undefined;
  }
  if (u.username || u.password) return undefined;
  if (u.protocol === "https:") return u.href;
  if (u.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(u.hostname))
    return u.href;
  return undefined;
}

/** One line of the stream as a `ConnectEvent`, or undefined for anything else. */
export function parseConnectLine(line: string): ConnectEvent | undefined {
  let v: unknown;
  try {
    v = JSON.parse(line);
  } catch {
    return undefined;
  }
  if (typeof v !== "object" || v === null || Array.isArray(v)) return undefined;
  const o = v as Record<string, unknown>;
  if (o.connected === true) return { connected: true };
  if (typeof o.error === "string") return { error: o.error };
  const p = o.prompt;
  if (typeof p === "object" && p !== null) {
    const { url, userCode } = p as Record<string, unknown>;
    if (typeof url !== "string") return undefined;
    return typeof userCode === "string" ? { prompt: { url, userCode } } : { prompt: { url } };
  }
  return undefined;
}

export type ConnectOutcome = { ok: true } | { ok: false; error: string };

export const ENDED_EARLY =
  "The connection attempt ended without an answer. Nothing was connected; try again.";
export const UNSAFE_LINK =
  "The server sent a sign-in link this page won't open (not https). Nothing was connected.";

/**
 * Reads `connect`'s NDJSON answer to its end: each prompt goes to `onPrompt` (once its link is
 * safe), and the last line decides. A stream that ends or breaks before `connected` or `error`
 * failed.
 */
export async function readConnectStream(
  body: ReadableStream<Uint8Array>,
  onPrompt: (prompt: ConnectPrompt) => void,
): Promise<ConnectOutcome> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  const handle = (line: string): ConnectOutcome | undefined => {
    if (!line.trim()) return undefined;
    const e = parseConnectLine(line);
    if (!e) return undefined;
    if ("connected" in e) return { ok: true };
    if ("error" in e) return { ok: false, error: e.error };
    const url = safeLink(e.prompt.url);
    if (!url) return { ok: false, error: UNSAFE_LINK };
    onPrompt(e.prompt.userCode !== undefined ? { url, userCode: e.prompt.userCode } : { url });
    return undefined;
  };
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (value) buffer += decoder.decode(value, { stream: true });
      let nl = buffer.indexOf("\n");
      while (nl >= 0) {
        const out = handle(buffer.slice(0, nl));
        buffer = buffer.slice(nl + 1);
        if (out) {
          await reader.cancel().catch(() => {});
          return out;
        }
        nl = buffer.indexOf("\n");
      }
      if (done) {
        const out = handle(buffer + decoder.decode());
        return out ?? { ok: false, error: ENDED_EARLY };
      }
    }
  } catch (e) {
    if (e instanceof Error && e.name === "AbortError") return { ok: false, error: "Cancelled" };
    return { ok: false, error: ENDED_EARLY };
  }
}
