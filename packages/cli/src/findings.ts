/**
 * `factory findings`: the weekly findings report (architecture plan §5.12, step 1 "Mine"). The
 * mining and the rendering are @agentrail/ledger's (`mineFindings`, `renderFindingsMarkdown`,
 * `renderFindingsJson`); this reads the entries and picks the window.
 *
 * The entries come from the event store `factory up` writes, folded with `projectLedger`, or from
 * a ledger JSONL file. The store is read from a copy, so its open never writes the original and
 * `factory up` can keep running. The copy is one consistent state of the store, even while
 * `factory up` writes it (see findings-snapshot.ts).
 */
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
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
import type { FindingsArgs } from "./findings-args.ts";
import { type SnapshotOptions, snapshotSqlite } from "./findings-snapshot.ts";
import { allEvents, type StoreRuntime } from "./ledger.ts";
import { defaultStateDir } from "./up.ts";

export type FindingsRuntime = Pick<StoreRuntime, "openStore" | "cwd" | "out" | "err"> & {
  /** The clock, for the default `--until`. Default: Date.now. */
  now?: () => number;
  /** How the live store's files are read for the copy. Default: from disk. */
  snapshot?: SnapshotOptions;
};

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

/** Entries from the event store in `dir`, read from a copy. Undefined when it can't be read. */
async function fromStore(dir: string, rt: FindingsRuntime): Promise<LedgerEntry[] | undefined> {
  const path = join(dir, "factory.sqlite");
  // Opening a store creates it; only one that already exists is read.
  if (!existsSync(path)) {
    rt.err(
      `factory: no event store in ${dir}; findings reads the store \`factory up\` writes (pass --state-dir, or --ledger for a JSONL file)\n`,
    );
    return undefined;
  }
  const copyDir = mkdtempSync(join(tmpdir(), "factory-findings-"));
  try {
    const copy = join(copyDir, "factory.sqlite");
    await snapshotSqlite(path, copy, rt.snapshot);
    const store = await rt.openStore(copy);
    try {
      const source = await coreSource(store);
      try {
        return projectLedger(await allEvents(source));
      } finally {
        await source.close();
      }
    } finally {
      await store.close();
    }
  } catch (error) {
    rt.err(`factory: cannot read the event store ${path}: ${String(error)}\n`);
    return undefined;
  } finally {
    rmSync(copyDir, { recursive: true, force: true });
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
