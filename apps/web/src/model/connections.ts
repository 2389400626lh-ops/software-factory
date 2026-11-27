/**
 * Connections (P2-29's broker, served by P2-38): the MCP servers this factory can connect, and
 * whether the viewer and the team hold a grant for each. Who may connect what follows the
 * `connect` route: your own needs `work_items.create`, the team's `connections.manage`. A replica
 * connects nothing: the broker is on the coordinator.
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
import type { ConnectPrompt, ConnectRequest } from "../data/client.ts";
import { isReplica, may, type Viewer } from "./access.ts";

export type ServerRow = {
  name: string;
  resource: string;
  scopes: string[];
  /** The viewer's own grant, if any */
  own?: ConnectionView;
  /** The team's grant, if any */
  team?: ConnectionView;
};

/** One row per configured server, with the viewer's and the team's grants; servers by name. */
export function serverRows(r: ConnectionsResponse): ServerRow[] {
  const rows = new Map<string, ServerRow>();
  for (const s of r.servers)
    rows.set(s.name, { name: s.name, resource: s.resource, scopes: [...s.scopes] });
  for (const c of r.connections) {
    // A grant for a server no longer configured still shows, so nobody thinks it gone
    const row = rows.get(c.server) ?? { name: c.server, resource: c.resource, scopes: [] };
    if (c.scope === "own") row.own = c;
    else row.team = c;
    rows.set(c.server, row);
  }
  return [...rows.values()].sort((a, b) => a.name.localeCompare(b.name));
}

/** May the viewer connect a server with this scope, on this node? */
export function mayConnect(
  viewer: Viewer,
  node: NodeView | undefined,
  scope: ConnectRequest["scope"],
): boolean {
  if (viewer.mode !== "team" || isReplica(node)) return false;
  return may(viewer, scope === "team" ? "connections.manage" : "work_items.create");
}

/** Why the viewer can't connect with this scope (a role), in a person's words. */
export const whyNotConnect = (scope: ConnectRequest["scope"]): string =>
  scope === "team"
    ? "Connecting a server for the whole team needs the admin role"
    : "Connecting a server needs the requester role";

/**
 * Whose connection a `needs_connection` block asks for, from its sentence (the engine writes
 * "… needs a connection to sentry for bot:acme" for the team's grant, "for user:…" for a
 * person's). Only a starting point for the Connect flow: the person can switch. Undefined when
 * the sentence doesn't say.
 */
export function scopeHint(detail: string | undefined): ConnectRequest["scope"] | undefined {
  if (!detail) return undefined;
  if (/\bfor bot:/.test(detail)) return "team";
  if (/\bfor user:/.test(detail)) return "own";
  return undefined;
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
