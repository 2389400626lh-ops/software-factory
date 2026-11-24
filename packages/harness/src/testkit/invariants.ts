/**
 * The ordering rules from events.ts as a checker. Returns every violation as
 * a sentence, so a failing test says what broke rather than "false".
 */

import type { HarnessSession, TurnResult } from "../driver.ts";
import type { HarnessEvent } from "../events.ts";

export function checkEventInvariants(events: readonly HarnessEvent[]): string[] {
  const problems: string[] = [];
  if (events.length === 0) return ["no events"];

  for (let i = 1; i < events.length; i++) {
    const prev = events[i - 1] as HarnessEvent;
    const cur = events[i] as HarnessEvent;
    if (cur.seq !== prev.seq + 1)
      problems.push(`seq jumps from ${prev.seq} to ${cur.seq} at index ${i}`);
    if (cur.turn < prev.turn)
      problems.push(`turn goes back from ${prev.turn} to ${cur.turn} at seq ${cur.seq}`);
  }

  const byTurn = new Map<number, HarnessEvent[]>();
  for (const e of events) {
    const list = byTurn.get(e.turn) ?? [];
    list.push(e);
    byTurn.set(e.turn, list);
  }

  for (const [turn, list] of byTurn) {
    const where = `turn ${turn}`;
    const first = list[0] as HarnessEvent;
    const last = list[list.length - 1] as HarnessEvent;
    if (first.type !== "turn.started")
      problems.push(`${where} starts with ${first.type}, not turn.started`);
    const terminals = list.filter((e) => e.type === "turn.completed");
    if (terminals.length !== 1)
      problems.push(`${where} has ${terminals.length} turn.completed events`);
    if (last.type !== "turn.completed")
      problems.push(`${where} ends with ${last.type}, not turn.completed`);
    if (list.filter((e) => e.type === "turn.started").length !== 1) {
      problems.push(`${where} has more than one turn.started`);
    }

    const open = new Set<string>();
    const closed = new Set<string>();
    const completedMessages = new Set<string>();
    const usageEvents = list.filter((e) => e.type === "usage");
    let asked = false;
    for (const e of list) {
      switch (e.type) {
        case "tool.started":
          if (open.has(e.callId) || closed.has(e.callId))
            problems.push(`${where}: tool ${e.callId} started twice`);
          open.add(e.callId);
          break;
        case "tool.completed":
          if (!open.has(e.callId))
            problems.push(`${where}: tool ${e.callId} completed without a start`);
          open.delete(e.callId);
          closed.add(e.callId);
          break;
        case "command.executed":
        case "file.changed":
          if (!closed.has(e.callId)) {
            problems.push(`${where}: ${e.type} for ${e.callId} before its tool.completed`);
          }
          break;
        case "message.delta":
          if (completedMessages.has(e.messageId)) {
            problems.push(`${where}: delta for ${e.messageId} after it completed`);
          }
          break;
        case "message.completed":
          completedMessages.add(e.messageId);
          break;
        case "question.asked":
          asked = true;
          break;
        case "turn.completed":
          if (open.size > 0)
            problems.push(`${where}: tools left open at turn.completed: ${[...open].join(", ")}`);
          if (e.status === "failed" && !e.error)
            problems.push(`${where}: failed turn without an error`);
          if (e.status !== "failed" && e.error)
            problems.push(`${where}: ${e.status} turn carries an error`);
          if (e.question && !asked)
            problems.push(`${where}: question on turn.completed without question.asked`);
          if (usageEvents.length > 1) problems.push(`${where}: ${usageEvents.length} usage events`);
          if (usageEvents.length === 1) {
            const u = usageEvents[0] as Extract<HarnessEvent, { type: "usage" }>;
            if (JSON.stringify(u.usage) !== JSON.stringify(e.usage)) {
              problems.push(`${where}: usage event disagrees with turn.completed`);
            }
          }
          break;
        default:
          break;
      }
    }
  }
  return problems;
}

/** Collects every event of an async iterable. */
export async function collect<T>(iterable: AsyncIterable<T>): Promise<T[]> {
  const out: T[] = [];
  for await (const item of iterable) out.push(item);
  return out;
}

export interface TurnTranscript {
  readonly events: HarnessEvent[];
  readonly result: TurnResult;
}

/** Runs one turn to the end and collects its events. */
export async function runOneTurn(session: HarnessSession, prompt: string): Promise<TurnTranscript> {
  const run = session.sendTurn({ prompt });
  if (!run.ok) throw new Error(`sendTurn failed: ${run.error.code}: ${run.error.message}`);
  const [events, result] = await Promise.all([collect(run.value.events), run.value.result]);
  return { events, result };
}
