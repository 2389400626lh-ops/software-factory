/**
 * React bindings for the FactoryClient: a provider and hooks that load a snapshot and reload it
 * when an event arrives ("event, then refetch", over SSE or the fixtures' timer). Reloads are
 * coalesced: a burst of events while a load is in flight causes one more load, not one per event.
 */

import type {
  BudgetsResponse,
  ConnectionsResponse,
  ContextRecordResponse,
  DirectoryResponse,
  FindingsReportsResponse,
  LedgerEntry,
  NodeSummary,
  NodeView,
  RunPreviewsResponse,
  TeamPolicyResponse,
  WorkflowsResponse,
} from "@agentrail/contracts";
import {
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { narrow, type Viewer } from "../model/access.ts";
import type { RunEvent } from "../model/events.ts";
import type { McpSetup } from "../model/mcp-setup.ts";
import type { InboxItem, Principal, RunDetail, RunSummary } from "../model/types.ts";
import type {
  BlobText,
  Capabilities,
  ConnectionState,
  FactoryClient,
  Result,
  Unsubscribe,
  WorkItemRow,
} from "./client.ts";
import { NOT_SERVED } from "./client.ts";
import type { FixtureControls } from "./fixture-client.ts";

type Ctx = {
  client: FactoryClient;
  controls?: FixtureControls;
  /** Set when the app fell back to demo data: why */
  demoReason?: string;
  /** The server's version, over the API */
  serverVersion?: string;
};

const ClientContext = createContext<Ctx | null>(null);

export function FactoryProvider({
  client,
  controls,
  demoReason,
  serverVersion,
  children,
}: Ctx & { children: ReactNode }) {
  const value = useMemo(
    () => ({ client, controls, demoReason, serverVersion }),
    [client, controls, demoReason, serverVersion],
  );
  return <ClientContext.Provider value={value}>{children}</ClientContext.Provider>;
}

export function useFactory(): Ctx {
  const ctx = useContext(ClientContext);
  if (!ctx) throw new Error("useFactory outside FactoryProvider");
  return ctx;
}

/** Optional factory context for components that may also render standalone in tests. */
export function useOptionalFactory(): Ctx | null {
  return useContext(ClientContext);
}

/** The signed-in person; changes when the fixture "act as" switch is used. */
export function useMe(): Principal {
  const { client, controls } = useFactory();
  const subscribe = useCallback(
    (cb: () => void) => controls?.subscribeSession(cb) ?? (() => {}),
    [controls],
  );
  return useSyncExternalStore(subscribe, client.me, client.me);
}

/** The signed-in person's mode, roles and permitted actions (ADR-0015); solo in Phase 1. */
export function useViewer(): Viewer {
  const { client, controls } = useFactory();
  const subscribe = useCallback(
    (cb: () => void) => controls?.subscribeSession(cb) ?? (() => {}),
    [controls],
  );
  return useSyncExternalStore(subscribe, client.viewer, client.viewer);
}

/** How often the node that answered is asked again: a replica's staleness changes by itself. */
export const NODE_POLL_MS = 15_000;

const NodeContext = createContext<NodeView | undefined>(undefined);

/**
 * Asks the node that answered (`HealthResponse.node`) now and every `NODE_POLL_MS`, for the
 * replica banner and the buttons a replica can't offer. Wraps the app once, in the shell. A solo
 * or Phase 1 server names no node and never becomes a replica, so it is asked once.
 */
export function NodeProvider({ children }: { children: ReactNode }) {
  const { client } = useFactory();
  const [node, setNode] = useState<NodeView | undefined>(undefined);
  useEffect(() => {
    let alive = true;
    let timer: ReturnType<typeof setInterval> | undefined;
    const ask = () =>
      client.node().then(
        (n) => {
          if (!alive) return;
          setNode(n);
          if (n === undefined || n.role === "solo") {
            if (timer !== undefined) clearInterval(timer);
            timer = undefined;
          } else if (timer === undefined) timer = setInterval(ask, NODE_POLL_MS);
        },
        () => {},
      );
    void ask();
    return () => {
      alive = false;
      if (timer !== undefined) clearInterval(timer);
    };
  }, [client]);
  return <NodeContext.Provider value={node}>{children}</NodeContext.Provider>;
}

/** The node that answered; undefined on a solo or Phase 1 server (and before the first answer). */
export function useNode(): NodeView | undefined {
  return useContext(NodeContext);
}

/**
 * What this client can do, as this viewer on this node may use it, for one run (by its recorded
 * requester) or runs in general. Solo mode: `client.capabilities` itself, unchanged.
 */
export function useCaps(requesterId?: string): Capabilities {
  const { client } = useFactory();
  const viewer = useViewer();
  const node = useNode();
  return useMemo(
    () => narrow(client.capabilities, viewer, node, requesterId),
    [client.capabilities, viewer, node, requesterId],
  );
}

/** `useCaps` for many runs at once (Inbox rows): one function, by requester. */
export function useCapsFor(): (requesterId: string | undefined) => Capabilities {
  const { client } = useFactory();
  const viewer = useViewer();
  const node = useNode();
  return useCallback(
    (requesterId) => narrow(client.capabilities, viewer, node, requesterId ?? ""),
    [client.capabilities, viewer, node],
  );
}

type Live<T> = {
  data: T | undefined;
  loading: boolean;
  /** The last load failed; data, if any, is from an earlier load */
  error: string | undefined;
  reload: () => void;
  syncedAt: number;
};

function useLive<T>(
  load: () => Promise<T>,
  subscribe: (cb: (e: RunEvent) => void) => Unsubscribe,
  key: string,
): Live<T> {
  const [data, setData] = useState<T | undefined>(undefined);
  const [error, setError] = useState<string | undefined>(undefined);
  const [syncedAt, setSyncedAt] = useState(0);
  const loadRef = useRef(load);
  loadRef.current = load;
  const me = useMe();
  // One load at a time; events during a load ask for exactly one more
  const flight = useRef({ running: false, again: false, generation: 0 });
  const reload = useCallback(() => {
    const f = flight.current;
    if (f.running) {
      f.again = true;
      return;
    }
    f.running = true;
    const generation = f.generation;
    const done = () => {
      if (generation !== f.generation) return;
      f.running = false;
      if (f.again) {
        f.again = false;
        reload();
      }
    };
    loadRef.current().then(
      (v) => {
        if (generation === f.generation) {
          setData(v);
          setError(undefined);
          setSyncedAt(Date.now());
        }
        done();
      },
      (e: unknown) => {
        if (generation === f.generation) setError(e instanceof Error ? e.message : String(e));
        done();
      },
    );
  }, []);
  // Reload when the key or the acting person changes
  // biome-ignore lint/correctness/useExhaustiveDependencies: key and me.id are the reload triggers
  useEffect(() => {
    const f = flight.current;
    f.generation++;
    f.running = false;
    f.again = false;
    setData(undefined);
    setError(undefined);
    reload();
    return () => {
      f.generation++;
    };
  }, [key, me.id, reload]);
  useEffect(() => subscribe(() => reload()), [subscribe, reload]);
  return { data, loading: data === undefined && error === undefined, error, reload, syncedAt };
}

/** The live stream's health: "live", "connecting", "reconnecting" or "offline". */
export function useConnection(): ConnectionState {
  const { client } = useFactory();
  const subscribe = useCallback((cb: () => void) => client.subscribeConnection(cb), [client]);
  return useSyncExternalStore(subscribe, client.connection, client.connection);
}

export function useInbox(): Live<InboxItem[]> {
  const { client } = useFactory();
  const sub = useCallback((cb: (e: RunEvent) => void) => client.subscribe(cb), [client]);
  return useLive(() => client.listInbox(), sub, "inbox");
}

export function useRuns(): Live<RunSummary[]> {
  const { client } = useFactory();
  const sub = useCallback((cb: (e: RunEvent) => void) => client.subscribe(cb), [client]);
  return useLive(() => client.listRuns(), sub, "runs");
}

export function useRun(id: string): Live<RunDetail | null> {
  const { client } = useFactory();
  const sub = useCallback((cb: (e: RunEvent) => void) => client.subscribeRun(id, cb), [client, id]);
  return useLive(() => client.getRun(id), sub, `run:${id}`);
}

export function useDiffViewed(id: string): Live<string[]> {
  const { client } = useFactory();
  const sub = useCallback((cb: (e: RunEvent) => void) => client.subscribeRun(id, cb), [client, id]);
  return useLive(() => client.diffViewed(id), sub, `viewed:${id}`);
}

/** The run ledger; reloaded when events arrive, since a finishing run adds or changes an entry. */
export function useLedger(): Live<LedgerEntry[]> {
  const { client } = useFactory();
  const sub = useCallback((cb: (e: RunEvent) => void) => client.subscribe(cb), [client]);
  return useLive(() => client.listLedger(), sub, "ledger");
}

/** Work items with their runs; reloaded on events, since a new run or a finished one changes it. */
export function useWorkItems(): Live<WorkItemRow[]> {
  const { client } = useFactory();
  const sub = useCallback((cb: (e: RunEvent) => void) => client.subscribe(cb), [client]);
  return useLive(() => client.listWorkItems(), sub, "work-items");
}

const NEVER: Unsubscribe = () => {};

/** The effective workflows. They change only when the factory's config does, so no live reload. */
export function useWorkflows(): Live<WorkflowsResponse> {
  const { client } = useFactory();
  const sub = useCallback(() => NEVER, []);
  return useLive(() => client.listWorkflows(), sub, "workflows");
}

export type BlobState =
  | { status: "idle" }
  | { status: "loading" }
  | { status: "ready"; blob: BlobText }
  | { status: "failed"; error: string };

/** One stored blob by hash (a plan, a triage result, a transcript). Content never changes. */
export function useBlob(hash: string | undefined): BlobState {
  const { client } = useFactory();
  const [state, setState] = useState<BlobState>({ status: hash ? "loading" : "idle" });
  useEffect(() => {
    if (!hash) {
      setState({ status: "idle" });
      return;
    }
    let alive = true;
    setState({ status: "loading" });
    client.getBlob(hash).then(
      (r) => {
        if (!alive) return;
        setState(r.ok ? { status: "ready", blob: r.value } : { status: "failed", error: r.error });
      },
      (e: unknown) => {
        if (alive)
          setState({ status: "failed", error: e instanceof Error ? e.message : String(e) });
      },
    );
    return () => {
      alive = false;
    };
  }, [client, hash]);
  return state;
}

/** A Result-returning read as a live value: `data` on success, `error` with its sentence. */
function unwrap<T>(read: () => Promise<Result<T>>): () => Promise<T> {
  return () =>
    read().then((r) => {
      if (!r.ok) throw new Error(r.error);
      return r.value;
    });
}

/** Team mode: the directory, reloaded when events arrive (a directory change is an event too). */
export function useDirectory(): Live<DirectoryResponse> {
  const { client } = useFactory();
  const sub = useCallback((cb: (e: RunEvent) => void) => client.subscribe(cb), [client]);
  return useLive(
    unwrap(() => client.getDirectory()),
    sub,
    "directory",
  );
}

/** How often the node list is read again: it is live state, not events. */
export const NODES_POLL_MS = 10_000;

/** Team mode, maintainers: the workers and replicas, read again every `NODES_POLL_MS`. */
export function useNodes(): Live<NodeSummary[]> {
  const { client } = useFactory();
  const sub = useCallback((cb: (e: RunEvent) => void) => {
    const t = setInterval(
      () => cb({ type: "stream.resynced", runId: "", at: Date.now() }),
      NODES_POLL_MS,
    );
    return () => clearInterval(t);
  }, []);
  return useLive(
    unwrap(() => client.listNodes()),
    sub,
    "nodes",
  );
}

/** Team mode: the servers this factory can connect, with the viewer's and the team's grants. */
export function useConnections(): Live<ConnectionsResponse> {
  const { client } = useFactory();
  const sub = useCallback(() => NEVER, []);
  return useLive(
    unwrap(() => client.listConnections()),
    sub,
    "connections",
  );
}

/**
 * MCP server setup (servers, profile allowlists, whether this viewer may add or test). Fails with
 * `NOT_SERVED` when the client or the server has none.
 */
export function useMcpSetup(): Live<McpSetup> {
  const { client } = useFactory();
  const sub = useCallback(() => NEVER, []);
  return useLive(
    unwrap(() =>
      client.getMcpSetup
        ? client.getMcpSetup()
        : Promise.resolve({ ok: false as const, error: NOT_SERVED }),
    ),
    sub,
    "mcp-setup",
  );
}

/** Team mode: one context record with its revisions; `reload` after a write. */
export function useContextRecord(id: string): Live<ContextRecordResponse> {
  const { client } = useFactory();
  const sub = useCallback(() => NEVER, []);
  return useLive(
    unwrap(() => client.getContextRecord(id)),
    sub,
    `context:${id}`,
  );
}

/* ------------------------------------------------------------------ Wave 4 */

/** A run's open previews, read again on the run's events (one opens or closes with a lease). */
export function usePreviews(runId: string): Live<RunPreviewsResponse> {
  const { client } = useFactory();
  const sub = useCallback(
    (cb: (e: RunEvent) => void) => client.subscribeRun(runId, cb),
    [client, runId],
  );
  return useLive(
    unwrap(() => client.listPreviews(runId)),
    sub,
    `previews:${runId}`,
  );
}

/** The spend windows, read again on events (a run starting or ending moves them). */
export function useBudgets(): Live<BudgetsResponse> {
  const { client } = useFactory();
  const sub = useCallback((cb: (e: RunEvent) => void) => client.subscribe(cb), [client]);
  return useLive(
    unwrap(() => client.listBudgets()),
    sub,
    "budgets",
  );
}

/** The team policy; `reload` after a save. */
export function useTeamPolicy(): Live<TeamPolicyResponse> {
  const { client } = useFactory();
  const sub = useCallback(() => NEVER, []);
  return useLive(
    unwrap(() => client.getTeamPolicy()),
    sub,
    "team-policy",
  );
}

/** The findings reports, newest first; a new one is an event too. */
export function useFindingsReports(): Live<FindingsReportsResponse> {
  const { client } = useFactory();
  const sub = useCallback((cb: (e: RunEvent) => void) => client.subscribe(cb), [client]);
  return useLive(
    unwrap(() => client.listFindingsReports()),
    sub,
    "findings",
  );
}

/** The ledger for some directory groups (Insights by group); every entry with none. */
export function useLedgerOf(groups: readonly string[]): Live<LedgerEntry[]> {
  const { client } = useFactory();
  const key = groups.join(",");
  const sub = useCallback((cb: (e: RunEvent) => void) => client.subscribe(cb), [client]);
  return useLive(
    () => client.listLedger(key ? { group: key.split(",") } : undefined),
    sub,
    `ledger:${key}`,
  );
}

/** Directory group names by id (team mode), for windows and Insights; empty in solo mode. */
export function useGroupNames(): Map<string, string> {
  const { client } = useFactory();
  const viewer = useViewer();
  const [names, setNames] = useState<Map<string, string>>(new Map());
  useEffect(() => {
    if (viewer.mode !== "team") return;
    let alive = true;
    client.getDirectory().then((r) => {
      if (alive && r.ok)
        setNames(new Map(r.value.groups.map((g) => [g.id, g.displayName ?? g.id])));
    });
    return () => {
      alive = false;
    };
  }, [client, viewer.mode]);
  return names;
}

/** People by id, loaded once. */
export function usePeople(): Map<string, Principal> {
  const { client } = useFactory();
  const [people, setPeople] = useState<Map<string, Principal>>(new Map());
  useEffect(() => {
    let alive = true;
    client.listPeople().then((list) => {
      if (alive) setPeople(new Map(list.map((p) => [p.id, p])));
    });
    return () => {
      alive = false;
    };
  }, [client]);
  return people;
}

/** A clock that ticks every `ms`, for "synced 2s ago" and countdowns. */
export function useNow(ms = 1000): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), ms);
    return () => clearInterval(t);
  }, [ms]);
  return now;
}
