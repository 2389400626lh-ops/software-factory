import { createHash, randomUUID } from "node:crypto";
import { validRunId } from "@agentrail/context";
import type { StoreTransaction } from "@agentrail/store";
import { accessIn, leaseRecords, leaseState, runIn } from "@agentrail/workflow";
import { z } from "zod";
import type { FactoryMcpOptions } from "./server.ts";
import type { Session } from "./sessions.ts";
import { key, leaseId, tool } from "./tool.ts";

type Thread = {
  retry: string;
  questionId: string;
  fromRunId: string;
  toRunId: string;
  fromLease: string;
  toLease: string;
  question: string;
  answer?: string;
  expiresAt: number;
};
const digest = (...parts: string[]) =>
  createHash("sha256").update(JSON.stringify(parts)).digest("hex");
const unavailable = { ok: false, error: "peer_unavailable" } as const;
const text = z.string().trim().min(1).max(2048);
const address = z.strictObject({ leaseId });
const ask = address.extend({ key, toRunId: key, question: text });
const reply = address.extend({ questionId: key, answer: text });
type Operation =
  | { kind: "list"; candidates: string[] }
  | { kind: "ask"; input: z.output<typeof ask> }
  | { kind: "inbox" }
  | { kind: "reply"; input: z.output<typeof reply> };

/** Private to two current attempts. A replacement lease never inherits an inbox.
 * All admission, expiry, read and write decisions share the coordinator's lease transaction. */
export function peerTools(opts: FactoryMcpOptions, session: Session, bearer: string) {
  const { engine, sessions, dispatcher } = opts;
  async function participant(tx: StoreTransaction, runId: string, now: number) {
    if (!validRunId(runId)) return;
    const run = await runIn(tx, runId);
    // Keep independent fanout branches isolated and exclude restricted work.
    if (
      !run ||
      run.current.kind !== "agent" ||
      !run.current.lease ||
      run.workItem.domain !== "software" ||
      run.template.name.startsWith("sre.") ||
      /^(pagerduty|opsgenie|sentry)\./.test(run.workItem.source.type) ||
      run.restrictedLinks?.length ||
      run.restrictedOutputs?.length ||
      run.inputs?.some((i) => i.classification === "restricted") ||
      run.versions.some((a) => a.sensitivity === "restricted") ||
      run.control?.leaseId === run.current.lease.leaseId
    )
      return;
    const rec = await accessIn(tx, run.current.lease.leaseId);
    if (
      !rec ||
      rec.runId !== runId ||
      rec.closed ||
      rec.trusted ||
      rec.handingBack ||
      !run.workItem.repo ||
      run.workItem.repo !== rec.request.repo.slug ||
      !(await leaseState(tx, rec.fence, now)).live
    )
      return;
    const grant = await sessions.forWorker(rec.worker, tx);
    if (!grant || grant.runId !== runId || !grant.scopes.includes("peer.inbox")) return;
    const withdrawal = engine.options.modelWithdrawal;
    if (withdrawal && !(await withdrawal.authority.allows(tx, runId))) return;
    return {
      repo: run.workItem.repo,
      lease: rec.leaseId,
      grant,
      stage: rec.stage.id,
      requester: run.workItem.requester.id,
    };
  }
  async function transact(id: string, op: Operation) {
    const result = await engine.core.leases.under(async (tx) => {
      const now = engine.clock();
      const me = await participant(tx, session.runId, now);
      if (!me || me.lease !== id || me.grant.worker !== session.worker)
        return { ok: false, error: "unknown_claim" } as const;
      const repo = me.repo;
      async function recipient(runId: string) {
        if (runId === session.runId) return;
        const other = await participant(tx, runId, now);
        if (other?.repo === repo && other.grant.scopes.includes("peer.reply")) return other;
      }
      if (op.kind === "list") {
        const peers = [];
        for (const runId of op.candidates) {
          const target = await recipient(runId);
          if (target) peers.push({ runId, stage: target.stage, requester: target.requester });
          if (peers.length === 64) break;
        }
        return { ok: true, peers } as const;
      }
      const slot = `factory-mcp:peers:${digest(repo)}`;
      const saved: Thread[] = JSON.parse((await tx.get("lease", slot)) ?? "[]");
      const threads = saved.filter((t) => t.expiresAt > now);
      const save = () => tx.put("lease", slot, JSON.stringify(threads));
      if (op.kind === "inbox") {
        if (threads.length !== saved.length) await save();
        const visible = [];
        for (const t of threads) {
          if (t.fromLease !== id && t.toLease !== id) continue;
          const { fromLease, toLease, retry: _retry, ...message } = t;
          if (!t.answer) {
            const from = fromLease === id;
            const peer = await participant(tx, from ? t.toRunId : t.fromRunId, now);
            if (peer?.lease !== (from ? toLease : fromLease)) continue;
          }
          visible.push(message);
        }
        return { ok: true, threads: visible } as const;
      }
      if (op.kind === "ask") {
        const { toRunId, key, question } = op.input;
        const retry = digest(id, key);
        const clean = dispatcher.redactWorkerText(question, bearer);
        const prior = threads.find((t) => t.retry === retry);
        if (prior && (prior.toRunId !== toRunId || prior.question !== clean))
          return { ok: false, error: "key_conflict" } as const;
        const other = await recipient(toRunId);
        if (!other || (prior && prior.toLease !== other.lease)) return unavailable;
        const questionId = prior?.questionId ?? randomUUID();
        if (!prior) {
          if (
            threads.length >= 128 ||
            threads.filter((t) => t.fromLease === id).length >= 8 ||
            threads.filter((t) => t.toLease === other.lease).length >= 16
          )
            return { ok: false, error: "inbox_full" } as const;
          const expiresAt = Math.min(now + 15 * 60_000, session.expiresAt, other.grant.expiresAt);
          threads.push({
            retry,
            questionId,
            fromRunId: session.runId,
            toRunId,
            fromLease: id,
            toLease: other.lease,
            question: clean,
            expiresAt,
          });
          await save();
        }
        return { ok: true, questionId } as const;
      }
      const { questionId, answer } = op.input;
      const t = threads.find((t) => t.questionId === questionId && t.toLease === id);
      if (!t) return unavailable;
      const sender = await participant(tx, t.fromRunId, now);
      if (sender?.lease !== t.fromLease || sender.repo !== me.repo) return unavailable;
      const clean = dispatcher.redactWorkerText(answer, bearer);
      if (t.answer !== undefined && t.answer !== clean)
        return { ok: false, error: "already_answered" } as const;
      t.answer = clean;
      await save();
      return { ok: true, questionId } as const;
    });
    return result.ok ? result.value : ({ ok: false, error: result.error } as const);
  }
  return {
    async updates(id: string) {
      if (!session.scopes.includes("peer.inbox")) return [];
      const inbox = await transact(id, { kind: "inbox" });
      if (!("threads" in inbox)) return [];
      return inbox.threads
        .filter((t) => (t.fromRunId === session.runId ? !!t.answer : !t.answer))
        .map((t) => t.questionId);
    },
    tools: [
      tool(
        "peer.list",
        "List active same-repository runs accepting questions. Requires peer.inbox.",
        address,
        async ({ leaseId }) => {
          // Discovery is advisory. The transaction rechecks every candidate and both grants.
          const open = await leaseRecords(engine.options.store).open();
          const candidates = [...new Set(open.filter((r) => !r.trusted).map((r) => r.runId))];
          return transact(leaseId, { kind: "list", candidates });
        },
      ),
      tool(
        "peer.ask",
        "Ask another active run a question asynchronously. Retry with the same key. Check peer.inbox for a reply.",
        ask,
        async (input) => transact(input.leaseId, { kind: "ask", input }),
      ),
      tool(
        "peer.inbox",
        "Read private questions and answers for this lease. Check when progress returns peerUpdates.",
        address,
        async ({ leaseId }) => transact(leaseId, { kind: "inbox" }),
      ),
      tool(
        "peer.reply",
        "Answer an incoming peer question once by its questionId.",
        reply,
        async (input) => transact(input.leaseId, { kind: "reply", input }),
      ),
    ],
  };
}
