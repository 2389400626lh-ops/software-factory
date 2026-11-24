/**
 * Codex `exec --json` → normalized events.
 *
 * Event types (codex-rs/exec/src/exec_events.rs and the non-interactive docs):
 * `thread.started`, `turn.started`, `turn.completed` (usage), `turn.failed`
 * (error), `item.started` / `item.updated` / `item.completed` (item), and a
 * top-level `error`. Item types: `agent_message`, `reasoning`,
 * `command_execution`, `file_change`, `mcp_tool_call`, `web_search`,
 * `todo_list`, `error`, `collab_tool_call`.
 *
 * Codex sends whole items, not token deltas, so text arrives as
 * `message.completed` only. It reports tokens but never cost; the tracker
 * estimates cost from the caller's price table, or reports it unknown.
 */

import type { HarnessErrorCode, HarnessEventBody, ToolStatus, Usage } from "../events.ts";
import { harnessError } from "../events.ts";
import type { MappedRecord, ProtocolMapper, Terminal } from "../turn.ts";
import { isRecord, num, opt, type Rec, str } from "./util.ts";

export interface CodexMapperOptions {
  /** The factory `ask` tool as `mcp__<server>__<tool>`. Default `mcp__factory__ask`. */
  readonly askTool?: string;
  readonly outputLimit?: number;
}

export function createCodexExecJsonMapper(options: CodexMapperOptions = {}): ProtocolMapper {
  const askTool = options.askTool ?? "mcp__factory__ask";
  const outputLimit = options.outputLimit ?? 64 * 1024;
  const started = new Set<string>();
  const completed = new Set<string>();
  let lastText: string | undefined;

  const known = (events: HarnessEventBody[], terminal?: Terminal): MappedRecord =>
    terminal ? { known: true, events, terminal } : { known: true, events };

  const clip = (text: string): { output: string; truncated?: true } =>
    text.length > outputLimit
      ? { output: text.slice(0, outputLimit), truncated: true }
      : { output: text };

  /** Emits `tool.started` once per item id, even when Codex sends only the completed item. */
  const start = (
    events: HarnessEventBody[],
    body: Extract<HarnessEventBody, { type: "tool.started" }>,
  ): void => {
    if (started.has(body.callId)) return;
    started.add(body.callId);
    events.push(body);
  };

  const mapItem = (phase: "started" | "updated" | "completed", item: Rec): MappedRecord => {
    const id = str(item.id) ?? "unknown";
    const events: HarnessEventBody[] = [];
    const done = phase === "completed";
    if (done && completed.has(id)) return known([]);
    if (done) completed.add(id);
    switch (item.type) {
      case "agent_message": {
        const text = str(item.text) ?? "";
        if (done && text) {
          lastText = text;
          events.push({ type: "message.completed", messageId: id, channel: "text", text });
        }
        return known(events);
      }
      case "reasoning": {
        const text = str(item.text) ?? "";
        if (done && text) {
          events.push({ type: "message.completed", messageId: id, channel: "reasoning", text });
        }
        return known(events);
      }
      case "command_execution": {
        const command = str(item.command) ?? "";
        start(events, {
          type: "tool.started",
          callId: id,
          name: "shell",
          kind: "command",
          input: { command },
        });
        if (done) {
          const status = str(item.status);
          const exitCode = num(item.exit_code) ?? null;
          const toolStatus: ToolStatus =
            status === "declined"
              ? "denied"
              : status === "completed" && (exitCode ?? 0) === 0
                ? "ok"
                : "error";
          events.push({
            type: "tool.completed",
            callId: id,
            name: "shell",
            status: toolStatus,
            ...clip(str(item.aggregated_output) ?? ""),
          });
          events.push({
            type: "command.executed",
            callId: id,
            command,
            exitCode,
            status:
              status === "declined" ? "declined" : toolStatus === "ok" ? "completed" : "failed",
          });
          if (status === "declined") {
            events.push({
              type: "permission.requested",
              requestId: id,
              tool: "shell",
              input: { command },
              resolution: {
                decision: "deny",
                decidedBy: "harness",
                reason: "declined under the approval and sandbox policy set at spawn",
              },
            });
          }
        }
        return known(events);
      }
      case "file_change": {
        const changes = Array.isArray(item.changes) ? item.changes.filter(isRecord) : [];
        start(events, {
          type: "tool.started",
          callId: id,
          name: "apply_patch",
          kind: "file_change",
          input: { changes },
        });
        if (done) {
          const ok = str(item.status) === "completed";
          events.push({
            type: "tool.completed",
            callId: id,
            name: "apply_patch",
            status: ok ? "ok" : "error",
          });
          if (ok) {
            for (const change of changes) {
              const path = str(change.path);
              const kind = str(change.kind);
              if (path && (kind === "add" || kind === "update" || kind === "delete")) {
                events.push({ type: "file.changed", callId: id, path, kind });
              }
            }
          }
        }
        return known(events);
      }
      case "mcp_tool_call": {
        const name = `mcp__${str(item.server) ?? "unknown"}__${str(item.tool) ?? "unknown"}`;
        const input = item.arguments ?? null;
        const isAsk = name === askTool;
        if (!started.has(id)) {
          start(events, {
            type: "tool.started",
            callId: id,
            name,
            kind: isAsk ? "question" : "mcp",
            input,
          });
          if (isAsk) {
            const args = isRecord(input) ? input : {};
            events.push({
              type: "question.asked",
              questionId: id,
              text: str(args.question) ?? str(args.text) ?? JSON.stringify(input),
            });
          }
        }
        if (done) {
          const ok = str(item.status) === "completed";
          const error = isRecord(item.error) ? str(item.error.message) : undefined;
          events.push({
            type: "tool.completed",
            callId: id,
            name,
            status: ok ? "ok" : "error",
            ...clip(ok ? mcpResultText(item.result) : (error ?? "")),
          });
        }
        return known(events);
      }
      case "web_search": {
        start(events, {
          type: "tool.started",
          callId: id,
          name: "web_search",
          kind: "web",
          input: { query: str(item.query) ?? "" },
        });
        if (done)
          events.push({ type: "tool.completed", callId: id, name: "web_search", status: "ok" });
        return known(events);
      }
      case "todo_list": {
        const items = Array.isArray(item.items) ? item.items.filter(isRecord) : [];
        events.push({
          type: "plan.updated",
          items: items.map((t) => ({ text: str(t.text) ?? "", done: t.completed === true })),
        });
        return known(events);
      }
      case "error": {
        if (done || phase === "started") {
          events.push({
            type: "error",
            error: harnessError(
              "harness_error",
              str(item.message) ?? "codex reported an error item",
              {
                fatal: false,
              },
            ),
          });
        }
        return known(events);
      }
      default:
        return { known: false, events: [] };
    }
  };

  return {
    map(rec) {
      switch (rec.type) {
        case "thread.started": {
          const sessionId = str(rec.thread_id);
          return known(sessionId ? [{ type: "session.started", sessionId }] : []);
        }
        case "turn.started":
          return known([]);
        case "item.started":
        case "item.updated":
        case "item.completed": {
          if (!isRecord(rec.item)) return known([]);
          const phase = rec.type.slice("item.".length) as "started" | "updated" | "completed";
          return mapItem(phase, rec.item);
        }
        case "turn.completed":
          return known([], {
            status: "completed",
            ...(isRecord(rec.usage) ? { usage: codexUsage(rec.usage) } : {}),
            ...opt("result", lastText),
          });
        case "turn.failed": {
          const message =
            (isRecord(rec.error) ? str(rec.error.message) : undefined) ?? "codex turn failed";
          const code = codexErrorCode(message);
          return known([], {
            status: "failed",
            error: harnessError(code, message, {
              retryable: code === "rate_limited" || code === "api_error",
            }),
          });
        }
        case "error": {
          const message = str(rec.message) ?? "codex reported an error";
          return known([
            {
              type: "error",
              error: harnessError(codexErrorCode(message), message, {
                fatal: false,
                retryable: true,
              }),
            },
          ]);
        }
        default:
          return { known: false, events: [] };
      }
    },
  };
}

/** OpenAI counts cached tokens inside `input_tokens` and reasoning inside `output_tokens`. */
export function codexUsage(u: Rec): Usage {
  return {
    inputTokens: num(u.input_tokens) ?? 0,
    outputTokens: num(u.output_tokens) ?? 0,
    cacheReadTokens: num(u.cached_input_tokens) ?? 0,
    cacheWriteTokens: num(u.cache_write_input_tokens) ?? 0,
    reasoningTokens: num(u.reasoning_output_tokens) ?? 0,
  };
}

/** Codex gives failures as free text; this is a best-effort classification. */
function codexErrorCode(message: string): HarnessErrorCode {
  const m = message.toLowerCase();
  if (/\b401\b|\b403\b|unauthorized|authenticat/.test(m)) return "auth_failed";
  if (/\b429\b|rate.?limit|usage limit|quota/.test(m)) return "rate_limited";
  if (/\b5\d\d\b|stream disconnected|reconnecting|overloaded/.test(m)) return "api_error";
  return "harness_error";
}

function mcpResultText(result: unknown): string {
  if (!isRecord(result) || !Array.isArray(result.content)) return "";
  return result.content
    .filter(isRecord)
    .map((part) =>
      part.type === "text" ? (str(part.text) ?? "") : `[${str(part.type) ?? "part"}]`,
    )
    .join("\n");
}
