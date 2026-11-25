/**
 * React bindings for the FactoryClient: a provider and hooks that load a snapshot and reload it
 * when an event arrives ("event, then refetch", over SSE or the fixtures' timer). Reloads are
 * coalesced: a burst of events while a load is in flight causes one more load, not one per event.
 */

import type { LedgerEntry, WorkflowsResponse } from "@agentrail/contracts";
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
import type { RunEvent } from "@/model/events";
import type { InboxItem, Principal, RunDetail, RunSummary } from "@/model/types";
import type {
  BlobText,
  ConnectionState,
  FactoryClient,
  Unsubscribe,
  WorkItemRow,
} from "./client.ts";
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

/** The signed-in person; changes when the fixture "act as" switch is used. */
export function useMe(): Principal {
  const { client, controls } = useFactory();
  const subscribe = useCallback(
    (cb: () => void) => controls?.subscribeSession(cb) ?? (() => {}),
    [controls],
  );
  return useSyncExternalStore(subscribe, client.me, client.me);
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
