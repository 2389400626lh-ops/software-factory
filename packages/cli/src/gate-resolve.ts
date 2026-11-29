import { randomUUID } from "node:crypto";
import { readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { LedgerEntry, LedgerOutcome } from "@agentrail/contracts";
import { exportJsonl, parseJsonl } from "@agentrail/ledger";
import { coreSource } from "@agentrail/server";
import { resolvePullRequest, sourceVerifyLog, workItemIdFor } from "@agentrail/verify";
import { GATE_EXIT, type GateResolveArgs } from "./gate-args.ts";
import type { StoreRuntime } from "./ledger.ts";
import { defaultStateDir } from "./up.ts";

type ResolveRuntime = StoreRuntime & {
  env: Readonly<Record<string, string | undefined>>;
  now?: () => number;
};

/** An exported ledger retains the edit count, with no artifact or first-pass history. */
function resolvedEntry(entry: LedgerEntry, resolution: GateResolveArgs["outcome"], now: number) {
  const time = Math.max(now, Date.parse(entry.updatedAt));
  const at = new Date(time).toISOString();
  const outcome: LedgerOutcome = {
    value:
      resolution === "closed"
        ? "rejected"
        : entry.outcome.edits > 0
          ? "accepted_after_edits"
          : "accepted_untouched",
    basis: resolution === "closed" ? "change_closed" : "change_merged",
    determinedAt: at,
    decidedBy: entry.outcome.decidedBy === "auto" ? "auto" : "human",
    edits: entry.outcome.edits,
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

async function resolveLedger(path: string, args: GateResolveArgs, host: string, now: number) {
  const workItemId = await workItemIdFor(host, args.repo, args.pr);
  const { entries, problems } = parseJsonl(readFileSync(path, "utf8"));
  if (problems.length) throw Error(`Invalid ledger entry at line ${problems[0]?.line}`);
  const entry = entries
    .filter(({ verifyOnly, workItem }) => verifyOnly && workItem.id === workItemId)
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0];
  if (!entry) return undefined;
  const next = resolvedEntry(entry, args.outcome, now);
  if (entry.outcome.basis === next.outcome.basis) return entry.runId;
  if (entry.outcome.value !== "pending")
    throw Error(`Ledger entry ${entry.id} is already settled (${entry.outcome.value})`);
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
      runId = await resolveLedger(resolve(rt.cwd, args.ledgerOut), args, host, now());
    } else {
      const path = args.store
        ? resolve(rt.cwd, args.store)
        : join(defaultStateDir(rt.cwd), "factory.sqlite");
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
