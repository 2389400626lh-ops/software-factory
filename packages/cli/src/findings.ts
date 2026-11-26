/**
 * `factory findings`: the weekly findings report (architecture plan §5.12, step 1 "Mine"). The
 * mining and the rendering are @agentrail/ledger's (`mineFindings`, `renderFindingsMarkdown`,
 * `renderFindingsJson`); this reads the entries and picks the window.
 *
 * The entries come from the event store `factory up` writes, folded with `projectLedger`, or from
 * a ledger JSONL file. The store is opened read-only (`openStoreReadOnly`), so findings never
 * writes it. A store a running `factory up` holds is refused, not read: `factory up` keeps
 * SQLite's exclusive lock until it stops, so no other process can read one consistent state.
 */
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type { LedgerEntry } from "@agentrail/contracts";
import {
  type FindingsWindow,
  mineFindings,
  parseJsonl,
  projectLedger,
  renderFindingsJson,
  renderFindingsMarkdown,
} from "@agentrail/ledger";
import { coreSource } from "@agentrail/server";
import type { EventStore } from "@agentrail/store";
import type { FindingsArgs } from "./findings-args.ts";
import { allEvents, type StoreRuntime } from "./ledger.ts";
import { defaultStateDir } from "./up.ts";

export type FindingsRuntime = Pick<StoreRuntime, "openStore" | "cwd" | "out" | "err"> & {
  /** The clock, for the default `--until`. Default: Date.now. */
  now?: () => number;
};

/** Why a store couldn't be opened read-only. */
export type ReadOnlyRefusal =
  /** Another process holds the store's lock: a running `factory up`. */
  | { reason: "held"; error: unknown }
  /**
   * The store has a hot journal (a `factory up` stopped in the middle of a write), which only a
   * writer can roll back. Some SQLite builds read the last committed state instead.
   */
  | { reason: "unfinished"; error: unknown }
  /**
   * Reading it needs a write first, which only `factory up` makes: a store in an older schema,
   * which the store's open migrates.
   */
  | { reason: "outdated"; error: unknown }
  | { reason: "other"; error: unknown };

/** The SQLite result code of a driver error: Bun's `code` name, or Node's `errcode` number. */
function sqliteCode(error: unknown): { name?: string; number?: number } {
  const e = (typeof error === "object" && error !== null ? error : {}) as Record<string, unknown>;
  return {
    ...(typeof e.code === "string" && e.code.startsWith("SQLITE_") ? { name: e.code } : {}),
    ...(typeof e.errcode === "number" ? { number: e.errcode } : {}),
  };
}

const SQLITE_BUSY = 5;
const SQLITE_READONLY = 8;
const SQLITE_READONLY_ROLLBACK = 776;

/** Sorts an error from opening or reading a store read-only. */
export function refusal(error: unknown): ReadOnlyRefusal {
  const code = sqliteCode(error);
  if (
    code.name?.startsWith("SQLITE_BUSY") ||
    (code.number !== undefined && (code.number & 0xff) === SQLITE_BUSY)
  )
    return { reason: "held", error };
  if (code.name === "SQLITE_READONLY_ROLLBACK" || code.number === SQLITE_READONLY_ROLLBACK)
    return { reason: "unfinished", error };
  // "attempt to write a readonly database": the open, or the engine's first read, wanted to write.
  if (code.name === "SQLITE_READONLY" || code.number === SQLITE_READONLY)
    return { reason: "outdated", error };
  return { reason: "other", error };
}

/**
 * Why `command` can't read the store at `path`, for the user. `instead` says what to do other than
 * stopping or starting `factory up`.
 */
export function refusalMessage(
  command: string,
  path: string,
  refused: ReadOnlyRefusal,
  instead: string,
): string {
  switch (refused.reason) {
    case "held":
      return `factory: the event store ${path} is held by a running \`factory up\`, so ${command} can't read it consistently; stop \`factory up\`${instead}\n`;
    case "unfinished":
      return `factory: the event store ${path} has an unfinished write from a \`factory up\` that stopped; start \`factory up\` once to recover it${instead}\n`;
    case "outdated":
      return `factory: the event store ${path} was written by an older \`factory up\` and must be upgraded before ${command} can read it; start \`factory up\` once${instead}\n`;
    default:
      return `factory: cannot read the event store ${path}: ${String(refused.error)}\n`;
  }
}

/**
 * Opens the SQLite event store at `path` read-only, through the runtime's own driver: the path
 * goes to `openStore` as a `file:` URI with `mode=ro`, which both drivers (bun:sqlite and Node's
 * node:sqlite) open read-only. Nothing is written, not even by the store's own open: its
 * migration finds the schema current and writes nothing, and a write would fail.
 *
 * The open itself reads the store, and a cheap read (one `sf_state` row) follows, so a store
 * another process holds fails here with SQLite's "database is locked": `factory up` keeps an
 * exclusive lock on its store until it stops. That is the signal for "held"; it isn't inferred
 * from the files.
 *
 * The store is opened with `locking_mode=exclusive` (`openSqlite`), so the shared lock its first
 * read takes is kept until `close`: no writer can commit in between, and every read sees the
 * same state, as one read transaction would. A `factory up` starting meanwhile can't take its
 * lock, and fails with "database is locked" too.
 */
export async function openStoreReadOnly(
  openStore: StoreRuntime["openStore"],
  path: string,
): Promise<{ ok: true; store: EventStore } | ({ ok: false } & ReadOnlyRefusal)> {
  let store: EventStore;
  try {
    store = await openStore(`${pathToFileURL(path).href}?mode=ro`);
  } catch (error) {
    return { ok: false, ...refusal(error) };
  }
  try {
    await store.transaction((tx) => tx.get("clock", "legacy-projections"));
  } catch (error) {
    await store.close().catch(() => {});
    return { ok: false, ...refusal(error) };
  }
  return { ok: true, store };
}

/** The window the arguments name, or an error message. */
export function findingsWindow(
  args: Pick<FindingsArgs, "since" | "until">,
  nowMs: number,
): { ok: true; window: FindingsWindow } | { ok: false; message: string } {
  const toMs = args.until === undefined ? nowMs : Date.parse(args.until);
  const fromMs = args.since.kind === "duration" ? toMs - args.since.ms : Date.parse(args.since.at);
  if (!(fromMs < toMs))
    return { ok: false, message: "the window is empty: --since must come before --until" };
  return {
    ok: true,
    window: { from: new Date(fromMs).toISOString(), to: new Date(toMs).toISOString() },
  };
}

/** Entries from a ledger JSONL file. Undefined when nothing could be read. */
function fromFile(file: string, rt: FindingsRuntime): LedgerEntry[] | undefined {
  let text: string;
  try {
    text = readFileSync(resolve(rt.cwd, file), "utf8");
  } catch {
    rt.err(`factory: cannot read ${file}\n`);
    return undefined;
  }
  const parsed = parseJsonl(text);
  for (const p of parsed.problems) rt.err(`factory: ${file}:${p.line}: ${p.message}\n`);
  if (parsed.entries.length === 0 && parsed.problems.length > 0) {
    rt.err("factory: no ledger entries could be read\n");
    return undefined;
  }
  return parsed.entries;
}

/** Entries from the event store in `dir`, opened read-only. Undefined when it can't be read. */
async function fromStore(dir: string, rt: FindingsRuntime): Promise<LedgerEntry[] | undefined> {
  const path = join(dir, "factory.sqlite");
  // Only a store that already exists is read.
  if (!existsSync(path)) {
    rt.err(
      `factory: no event store in ${dir}; findings reads the store \`factory up\` writes (pass --state-dir, or --ledger for a JSONL file)\n`,
    );
    return undefined;
  }
  const opened = await openStoreReadOnly(rt.openStore, path);
  if (!opened.ok) {
    rt.err(
      refusalMessage(
        "findings",
        path,
        opened,
        ", or pass --ledger <file> with an exported ledger (`factory gate run --ledger-out`)",
      ),
    );
    return undefined;
  }
  try {
    const source = await coreSource(opened.store);
    try {
      return projectLedger(await allEvents(source));
    } finally {
      await source.close();
    }
  } catch (error) {
    rt.err(refusalMessage("findings", path, refusal(error), ""));
    return undefined;
  } finally {
    await opened.store.close();
  }
}

export async function findingsCommand(args: FindingsArgs, rt: FindingsRuntime): Promise<number> {
  const window = findingsWindow(args, (rt.now ?? Date.now)());
  if (!window.ok) {
    rt.err(`factory: ${window.message}\n`);
    return 2;
  }
  const entries =
    args.ledger !== undefined
      ? fromFile(args.ledger, rt)
      : await fromStore(
          args.stateDir !== undefined ? resolve(rt.cwd, args.stateDir) : defaultStateDir(rt.cwd),
          rt,
        );
  if (entries === undefined) return 1;
  const report = mineFindings(entries, window.window);
  rt.out(args.json ? renderFindingsJson(report) : renderFindingsMarkdown(report));
  return 0;
}
