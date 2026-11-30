import { randomUUID } from "node:crypto";
import { readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { type LedgerEntry, type LedgerOutcome, validate } from "@agentrail/contracts";
import { exportJsonl, parseJsonl } from "@agentrail/ledger";
import { coreSource } from "@agentrail/server";
import {
  type ActionLedgerEntry,
  actionLedgerEntry,
  resolvePullRequest,
  sourceVerifyLog,
  workItemIdFor,
} from "@agentrail/verify";
import { GATE_EXIT, type GateResolveArgs } from "./gate-args.ts";
import type { StoreRuntime } from "./ledger.ts";
import { resolveDefaultStorePath } from "./store-path.ts";
import { defaultStateDir } from "./up.ts";

type ResolveRuntime = StoreRuntime & {
  env: Readonly<Record<string, string | undefined>>;
  now?: () => number;
};

function resolvedEntry(
  entry: LedgerEntry,
  resolution: GateResolveArgs["outcome"],
  now: number,
  headChanged: boolean,
) {
  const time = Math.max(now, Date.parse(entry.updatedAt));
  const at = new Date(time).toISOString();
  const edits = entry.outcome.edits + Number(headChanged);
  const outcome: LedgerOutcome = {
    value:
      resolution === "closed"
        ? "rejected"
        : edits > 0
          ? "accepted_after_edits"
          : "accepted_untouched",
    basis: resolution === "closed" ? "change_closed" : "change_merged",
    determinedAt: at,
    decidedBy: entry.outcome.decidedBy === "auto" ? "auto" : "human",
    edits,
    ...(resolution === "closed" ? { reason: "change_closed" } : {}),
  };
  return {
    ...entry,
    version: entry.version + 1,
    outcome,
    finishedAt: at,
    updatedAt: at,
    time: { ...entry.time, wallClockMs: time - Date.parse(entry.createdAt) },
  };
}

/** Legacy JSONL rows may require the matching local verification, if kept. */
async function verifiedHead(entry: LedgerEntry, rt: ResolveRuntime): Promise<string | undefined> {
  const path = resolveDefaultStorePath(defaultStateDir(rt.cwd));
  if (!statSync(path, { throwIfNoEntry: false })?.isFile()) return undefined;
  const stream = `run:${entry.runId}`;
  const store = await rt.openStore(path, { readOnly: true });
  try {
    return await store.transaction(async (tx) => {
      let head: string | undefined;
      let sameVerification = false;
      let cursor: number | string = 0;
      for (;;) {
        const page = await tx.historyPage(cursor, 256);
        for (const { event } of page) {
          if (event.stream !== stream || event.occurredAt > entry.updatedAt) continue;
          // Independent stores can verify the same PR under the same deterministic run ID.
          if (event.type === "run.created")
            sameVerification =
              event.node === entry.provenance.node && event.occurredAt === entry.createdAt;
          if (!sameVerification || event.type !== "artifact.recorded") continue;
          const checked = validate("Event", event);
          if (
            !checked.ok ||
            checked.value.type !== "artifact.recorded" ||
            checked.value.typeVersion !== 1
          )
            continue;
          const { manifest } = checked.value.payload;
          if (manifest.type === "git/pull_request" && manifest.git) head = manifest.git.commit;
        }
        const last = page.at(-1);
        if (!last || page.length < 256) return head;
        cursor = last.position;
      }
    });
  } finally {
    await store.close();
  }
}

function parseActionLedger(text: string): ActionLedgerEntry[] {
  const entries: ActionLedgerEntry[] = [];
  for (const [index, line] of text.split(/\r?\n/).entries()) {
    if (!line.trim()) continue;
    try {
      const { verifiedHeadSha, ...row } = JSON.parse(line);
      const {
        entries: [entry],
      } = parseJsonl(JSON.stringify(row));
      if (!entry) throw Error("Invalid ledger entry");
      entries.push(actionLedgerEntry(entry, verifiedHeadSha));
    } catch {
      throw Error(`Invalid ledger entry at line ${index + 1}`);
    }
  }
  return entries;
}

async function resolveLedger(
  path: string,
  args: GateResolveArgs,
  host: string,
  now: number,
  rt: ResolveRuntime,
) {
  const workItemId = await workItemIdFor(host, args.repo, args.pr);
  const entries = parseActionLedger(readFileSync(path, "utf8"));
  const entry = entries
    .filter(({ verifyOnly, workItem }) => verifyOnly && workItem.id === workItemId)
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0];
  if (!entry) return undefined;
  const basis = args.outcome === "closed" ? "change_closed" : "change_merged";
  if (entry.outcome.basis === basis) return entry.runId;
  if (entry.outcome.value !== "pending")
    throw Error(`Ledger entry ${entry.id} is already settled (${entry.outcome.value})`);
  const verified =
    args.outcome === "merged" && args.headSha
      ? (entry.verifiedHeadSha ?? (await verifiedHead(entry, rt)))
      : undefined;
  const next = resolvedEntry(
    entry,
    args.outcome,
    now,
    verified !== undefined && verified !== args.headSha,
  );
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    writeFileSync(
      temporary,
      exportJsonl(entries.map((row) => (row.id === entry.id ? next : row))),
      { flag: "wx", mode: 0o600 },
    );
    renameSync(temporary, path);
  } finally {
    rmSync(temporary, { force: true });
  }
  return entry.runId;
}

export async function gateResolve(args: GateResolveArgs, rt: ResolveRuntime): Promise<number> {
  try {
    const host = new URL(rt.env.GITHUB_SERVER_URL ?? "https://github.com").host;
    const now = rt.now ?? Date.now;
    let runId: string | undefined;
    if (args.ledgerOut !== undefined) {
      runId = await resolveLedger(resolve(rt.cwd, args.ledgerOut), args, host, now(), rt);
    } else {
      const path = args.store
        ? resolve(rt.cwd, args.store)
        : resolveDefaultStorePath(defaultStateDir(rt.cwd));
      if (!statSync(path).isFile()) throw Error(`Expected a SQLite event store at ${path}`);
      const store = await rt.openStore(path);
      try {
        const source = await coreSource(store);
        try {
          const result = await resolvePullRequest(
            sourceVerifyLog(source),
            {
              repo: args.repo,
              number: args.pr,
              resolution: args.outcome,
              observedVia: "action",
              ...(args.headSha ? { headSha: args.headSha } : {}),
            },
            { host, now },
          );
          if (!result.ok) throw Error(result.error);
          if (result.value.status === "resolved") runId = result.value.runId;
        } finally {
          await source.close();
        }
      } finally {
        await store.close();
      }
    }
    rt.out(
      runId
        ? `factory gate resolve: ${args.repo}#${args.pr} ${args.outcome} (${runId})\n`
        : `factory gate resolve: no verification for ${args.repo}#${args.pr}\n`,
    );
    return GATE_EXIT.satisfied;
  } catch (error) {
    rt.err(`factory gate resolve: ${error instanceof Error ? error.message : String(error)}\n`);
    return GATE_EXIT.error;
  }
}
