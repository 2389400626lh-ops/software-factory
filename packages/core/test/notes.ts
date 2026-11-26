// A small domain for the commit tests: notes, each posted by an effect and followed by a
// reminder timer. `completed` records a result as an event, except a `null` result, which
// settles the outbox row with no event at all (as a revert watch that found nothing does).
import type { EventStore } from "@agentrail/store";
import {
  type Command,
  type Domain,
  type EngineOptions,
  engine,
  type Json,
  type LogCommit,
} from "../src/index.ts";
import { withStores } from "./stores.ts";

export type Note =
  | { op: "add"; text: string; wait?: number; silent?: boolean; effect?: string }
  | { op: "result"; key: string; result: Json }
  | { op: "nothing" };
type Views = { notes: string[]; results: Json[] };

const user = { kind: "user", id: "test-user" } as const;
const system = { kind: "system", component: "test" } as const;

export const notes: Domain<Note, Views> = {
  projections: {
    notes: {
      perStream: true,
      initial: [],
      reduce: (all, e) =>
        e.type === "note.added" ? [...all, (e.payload as { text: string }).text] : all,
    },
    results: {
      initial: [],
      reduce: (all, e) => (e.type === "note.result" ? [...all, e.payload as Json] : all),
    },
  },
  decide(command) {
    const b = command.body;
    if (b.op === "nothing") return [];
    if (b.op === "result")
      return [{ type: "note.result", typeVersion: 1, payload: { key: b.key, result: b.result } }];
    const { text, wait, silent, effect } = b;
    return [
      {
        type: "note.added",
        typeVersion: 1,
        payload: {
          text,
          ...(wait === undefined ? {} : { wait }),
          ...(silent ? { silent } : {}),
          ...(effect === undefined ? {} : { effect }),
        },
      },
    ];
  },
  intents(e) {
    if (e.type !== "note.added") return {};
    const p = e.payload as { text: string; wait?: number; silent?: boolean; effect?: string };
    if (p.silent) return {};
    // `wait`: a receiver that can only look for an earlier post lets that call settle first.
    // `effect`: the post this row makes, when a note asks again for one an earlier note made.
    const wait = p.wait === undefined ? {} : { redeliverAfterMs: p.wait };
    const same = p.effect === undefined ? {} : { effectKey: p.effect };
    return {
      effects: [{ key: `post-${e.id}`, request: p.text, ...wait, ...same }],
      timers: [
        {
          key: `remind-${e.id}`,
          due: 1000,
          event: { type: "note.reminded", typeVersion: 1, payload: null },
        },
      ],
    };
  },
  completed: (effect, result) =>
    result === null || result === undefined
      ? undefined
      : {
          key: `result:${effect.key}`,
          stream: effect.stream,
          actor: system,
          body: { op: "result", key: effect.key, result },
        },
  workerCommand: (c) => c.body.op === "add",
  accepts: (e) => e.typeVersion === 1 && e.type.startsWith("note."),
};

export function add(key: string, text: string, more: Partial<Command<Note>> = {}): Command<Note> {
  return { key, stream: "board", actor: user, body: { op: "add", text }, ...more };
}

/** The identity a team-mode coordinator is started under, and how a replica names it. */
export const MINI = { coordinator: "mini", key: "test-key-mini" };
export const authority = (writer: string, epoch = 1) =>
  ({ epoch, ...MINI, writer, how: "initial" }) as const;

export type Notes = ReturnType<typeof engine<Note, Views>>;

export function coordinator(store: EventStore, clock: () => number, options: EngineOptions = {}) {
  return engine(store, "writer", notes, clock, { identity: MINI, ...options });
}
/** An engine that follows `mini` and ingests its commits. */
export async function replica(store: EventStore, clock: () => number, options: EngineOptions = {}) {
  const app = engine(store, "copy", notes, clock, { role: "replica", ...options });
  const followed = await app.follow(authority("writer"));
  if (!followed.ok) throw new Error(followed.error);
  return app;
}

/**
 * Pulls every commit `target` lacks from `source`, page by page, fetching a stubbed commit alone
 * as a replicator does. Returns how many it ingested.
 */
export async function sync(
  source: Pick<Notes, "commits" | "commit">,
  target: Pick<Notes, "head" | "ingestCommit">,
  { limit = 500, maxBytes = 4 * 1024 * 1024, sender = MINI.coordinator } = {},
) {
  let ingested = 0;
  for (;;) {
    const page = await source.commits(await target.head(), limit, maxBytes);
    if ("error" in page) throw new Error(`page refused: ${page.error}`);
    for (const entry of page.commits) {
      let commit: unknown = entry;
      if ("stub" in entry) {
        const bytes = await source.commit(entry.ref);
        if (!bytes || bytes.byteLength < entry.sizeBytes) throw new Error("stub not served");
        commit = JSON.parse(new TextDecoder().decode(bytes));
      }
      const result = await target.ingestCommit(commit, sender);
      if (!result.ok) throw new Error(`ingest refused: ${result.error}`);
      ingested++;
    }
    if (page.commits.length === 0) return ingested;
  }
}

/** Every commit in a log, whole. */
export async function log(source: Pick<Notes, "commits">) {
  const page = await source.commits(undefined, 100_000, Number.MAX_SAFE_INTEGER);
  if ("error" in page) throw new Error(page.error);
  return page.commits as LogCommit[];
}

/** The queue rows still pending, without what only the coordinator's own delivery changes. */
export async function pendingKeys(store: EventStore) {
  const rows = await store.transaction(async (tx) => (await tx.pending?.()) ?? []);
  return rows.map((row) => `${row.kind} ${row.key} ${row.body}`).sort();
}

/** Two separate stores of one kind, closed afterwards. */
export function withPair<T>(
  kind: Parameters<typeof withStores>[0],
  work: (a: EventStore, b: EventStore) => Promise<T>,
) {
  return withStores(kind, (openA) =>
    withStores(kind, async (openB) => {
      const a = await openA();
      try {
        const b = await openB();
        try {
          return await work(a, b);
        } finally {
          await b.close();
        }
      } finally {
        await a.close();
      }
    }),
  );
}
