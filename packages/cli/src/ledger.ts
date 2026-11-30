/**
 * `factory ledger import <file>`: ledger entries from elsewhere (a GitHub Action's
 * `factory gate run --ledger-out`) into the local event store, as `ledger.entry_imported` events.
 *
 * The plan comes from @agentrail/ledger (`parseJsonl`, `planImport`, `importFacts`): only entries
 * that change the ledger are appended, and each append's key is the entry's content digest, so
 * importing the same file twice, or overlapping files, never duplicates anything.
 *
 * Also the store helpers `factory gate run` shares: opening the state directory and reading the
 * whole log.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { type EventId, type FactoryEvent, type Principal, validate } from "@agentrail/contracts";
import { engine, type Fact } from "@agentrail/core";
import { canonicalJson, sha256Hex } from "@agentrail/gates";
import {
  entriesFromStreams,
  importFacts,
  type LedgerStreamRow,
  ledgerStreamProjection,
  parseJsonl,
  planImport,
} from "@agentrail/ledger";
import { CoreAppendError, type CoreSource, coreSource } from "@agentrail/server";
import type { EventStore, SqliteOpenOptions } from "@agentrail/store";
import type { LedgerImportArgs } from "./ledger-args.ts";
import { resolveDefaultStorePath } from "./store-path.ts";
import { defaultStateDir } from "./up.ts";

export interface StoreRuntime {
  /**
   * Opens (or creates) a SQLite event store; ":memory:" for a throwaway one. With `readOnly`, it
   * opens an existing file read-only and creates nothing.
   */
  openStore: (path: string, options?: SqliteOpenOptions) => Promise<EventStore>;
  cwd: string;
  out: (text: string) => void;
  err: (text: string) => void;
}

/** Creates the state directory, private and ignored by git (as `factory up` does). */
export function prepareStateDir(dir: string): void {
  const fresh = !existsSync(dir);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const ignore = join(dir, ".gitignore");
  if (fresh || !existsSync(ignore))
    writeFileSync(ignore, "# Local factory state (event store). Never commit it.\n*\n");
}

export type OpenedLog = {
  store: EventStore;
  source: CoreSource;
  /** The state directory, or undefined for an in-memory store. */
  dir: string | undefined;
  close(): Promise<void>;
};

/** Opens the event store in `dir`, or an in-memory one when `dir` is undefined. */
export async function openLog(
  rt: Pick<StoreRuntime, "openStore">,
  dir: string | undefined,
  options: { node?: string; owner?: Principal } = {},
): Promise<OpenedLog> {
  if (dir !== undefined) prepareStateDir(dir);
  const store = await rt.openStore(dir === undefined ? ":memory:" : resolveDefaultStorePath(dir));
  try {
    const source = await coreSource(store, {
      readOnly: true,
      ...(options.node === undefined ? {} : { node: options.node }),
      ...(options.owner === undefined ? {} : { owner: options.owner }),
    });
    return {
      store,
      source,
      dir,
      async close() {
        await source.close();
        await store.close();
      },
    };
  } catch (error) {
    await store.close();
    throw error;
  }
}

/** Every catalog event in the log, in order. */
export async function allEvents(source: CoreSource): Promise<FactoryEvent[]> {
  const events: FactoryEvent[] = [];
  let after: EventId | undefined;
  for (;;) {
    const page = await source.events({ limit: 1000, ...(after === undefined ? {} : { after }) });
    if (!page.ok) throw new Error(`reading the event log: ${page.error}`);
    events.push(...page.events);
    if (page.events.length < 1000) return events;
    after = page.events[page.events.length - 1]?.id;
  }
}

type LedgerCheckpoint = {
  after: string;
  anchor: EventId;
  streams: string[];
  order: [EventId, string][];
};
const CHECKPOINT = "ledger/streams/v1";

/** Read a consistent cut. Only the importing writer refreshes the derived
 * checkpoint. A read-only consumer backfills any unindexed tail in memory. */
export async function readLedgerEntries(store: EventStore, refresh = false) {
  return store.transaction(async (tx) => {
    const raw = await tx.get("checkpoint", CHECKPOINT);
    let prior: LedgerCheckpoint | undefined = raw ? JSON.parse(raw) : undefined;
    if (prior) {
      const [anchor] = await tx.historyPage(String(BigInt(prior.after) - 1n), 1);
      if (anchor?.event.id !== prior.anchor) prior = undefined;
    }
    const rows = new Map<string, LedgerStreamRow>();
    for (const stream of prior?.streams ?? []) {
      const row = await tx.get("checkpoint", CHECKPOINT + "/" + stream);
      if (row === undefined) throw new Error("missing ledger stream checkpoint");
      rows.set(stream, JSON.parse(row));
    }
    const changed = new Set<string>();
    const order = new Map(prior?.order);
    let after = prior?.after ?? "0";
    let anchor = prior?.anchor;
    for (;;) {
      const page = await tx.historyPage(after, 256);
      for (const { event, position } of page) {
        after = String(position);
        anchor = event.id;
        if (!ledgerStreamProjection.appliesTo(event) || !validate("Event", event).ok) continue;
        if (event.type === "work_item.created" || event.type === "work_item.classified")
          order.set(event.id, after);
        changed.add(event.stream);
        rows.set(
          event.stream,
          ledgerStreamProjection.reduce(
            rows.get(event.stream) ?? ledgerStreamProjection.initial,
            event,
          ),
        );
      }
      if (page.length < 256) break;
    }
    if (refresh && !store.readOnly && anchor && after !== prior?.after) {
      // Only ordering stamps still named by a row can participate in a future join.
      const needed = new Set<EventId>();
      for (const row of rows.values())
        for (const item of Object.values(row.workOrder)) {
          if (item.created) needed.add(item.created.id);
          if (item.classStamp) needed.add(item.classStamp.id);
        }
      for (const stream of changed)
        await tx.put("checkpoint", CHECKPOINT + "/" + stream, JSON.stringify(rows.get(stream)));
      await tx.put(
        "checkpoint",
        CHECKPOINT,
        JSON.stringify({
          after,
          anchor,
          streams: [...rows.keys()],
          order: [...order].filter(([id]) => needed.has(id)),
        } satisfies LedgerCheckpoint),
      );
    }
    return entriesFromStreams(rows.values(), {
      compareEventOrder: (a, b) => {
        const left = BigInt(order.get(a)!),
          right = BigInt(order.get(b)!);
        return left < right ? -1 : left > right ? 1 : 0;
      },
    });
  });
}

export async function ledgerImport(args: LedgerImportArgs, rt: StoreRuntime): Promise<number> {
  const path = resolve(rt.cwd, args.file);
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch {
    rt.err(`factory: cannot read ${args.file}\n`);
    return 2;
  }
  const parsed = parseJsonl(text);
  for (const p of parsed.problems) rt.err(`factory: ${args.file}:${p.line}: ${p.message}\n`);
  if (parsed.entries.length === 0 && parsed.problems.length > 0) {
    rt.err("factory: no ledger entries could be read\n");
    return 1;
  }

  const dir = args.stateDir ? resolve(rt.cwd, args.stateDir) : defaultStateDir(rt.cwd);
  let store: EventStore;
  try {
    prepareStateDir(dir);
    store = await rt.openStore(resolveDefaultStorePath(dir));
  } catch (error) {
    rt.err(`factory: cannot open the event store in ${dir}: ${String(error)}\n`);
    return 1;
  }
  try {
    const current = await readLedgerEntries(store);
    const plan = planImport(current, parsed.entries);
    const fileDigest = `sha256:${await sha256Hex(text)}`;
    const facts = importFacts(plan.changed, { name: basename(path), digest: fileDigest });
    const keyed = [];
    for (const f of facts)
      keyed.push({
        ...f,
        key: `ledger-import:${f.payload.entry.id}:${await sha256Hex(canonicalJson(f.payload.entry))}`,
        stream: "ledger:import",
        actor: { kind: "system" as const, component: "ledger-import" },
      });
    const writer = engine<Pick<Fact, "type" | "typeVersion" | "payload">, Record<string, never>>(
      store,
      "local",
      { projections: {}, decide: (cmd) => [cmd.body], accepts: (e) => validate("Event", e).ok },
    );
    for (const { key, stream, actor, type, typeVersion, payload } of keyed) {
      const result = await writer.handle({
        key,
        stream,
        actor,
        body: { type, typeVersion, payload },
      });
      if (!result.ok) throw new CoreAppendError(key, result.error);
    }
    if (keyed.length) await readLedgerEntries(store, true);
    const report = plan.report;
    if (args.json)
      rt.out(`${JSON.stringify({ file: args.file, problems: parsed.problems, ...report })}\n`);
    else {
      rt.out(
        `factory ledger import: ${report.added.length} added, ${report.replaced.length} updated, ${report.unchanged.length} unchanged, ${parsed.problems.length} bad line${parsed.problems.length === 1 ? "" : "s"} (${dir})\n`,
      );
      for (const c of report.conflicts)
        rt.out(`  conflict: ${c.id} version ${c.version} differs; kept the ${c.kept} entry\n`);
    }
    return 0;
  } finally {
    await store.close();
  }
}
