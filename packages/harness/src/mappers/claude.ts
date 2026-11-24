/**
 * Claude Code `--output-format stream-json` → normalized events.
 *
 * Record types handled (Claude Code headless docs and Agent SDK message
 * types; checked against T3 Code's recordings from Claude Code 2.1.111–2.1.326):
 *
 * - `system` / `init` → `session.started`. Other `system` subtypes: `api_retry`
 *   becomes a non-fatal `error`; hooks, `status`, `compact_boundary` and the
 *   like carry nothing a stage needs.
 * - `stream_event` (only with `--include-partial-messages`) → `message.delta`.
 * - `assistant` → `message.completed` per text or thinking block, and
 *   `tool.started` per `tool_use` block. Each line holds one content block.
 * - `user` → `tool.completed` per `tool_result`, plus the derived
 *   `command.executed` (Bash) and `file.changed` (Edit, Write, …).
 * - `result` → the terminal: status, final text, usage, reported cost, and a
 *   `permission.requested` record per entry in `permission_denials`.
 *
 * Message ids are `<api message id>#<block index>`: a streamed delta and the
 * completed block it belongs to get the same id.
 */

import type { FileChangeKind, HarnessEventBody, ToolKind, Usage } from "../events.ts";
import { type HarnessErrorCode, harnessError } from "../events.ts";
import type { MappedRecord, ProtocolMapper, Terminal } from "../turn.ts";
import { isRecord, isString, num, opt, type Rec, str } from "./util.ts";

export interface ClaudeMapperOptions {
  /** The factory `ask` tool as Claude Code names it. Default `mcp__factory__ask`. */
  readonly askTool?: string;
  /** Tool output longer than this is truncated in events. Default 64 KiB. */
  readonly outputLimit?: number;
}

const IGNORED_SYSTEM_SUBTYPES = new Set([
  "hook_started",
  "hook_progress",
  "hook_response",
  "status",
  "compact_boundary",
  "informational",
  "plugin_install",
  "session_state_changed",
  "worker_shutting_down",
  "thinking_tokens",
  "commands_changed",
  // Background task lifecycle. Not modeled yet: a factory turn waits for its own tools only.
  "task_started",
  "task_progress",
  "task_notification",
  // Documented, but its fields are not; denials are taken from `result.permission_denials`.
  "permission_denied",
]);

/** Record types that carry nothing for a stage. */
const IGNORED_TYPES = new Set([
  "rate_limit_event",
  "command_lifecycle",
  "control_request",
  "control_response",
  "control_cancel_request",
  "keep_alive",
  "tool_progress",
  "auth_status",
  "prompt_suggestion",
]);

export function createClaudeStreamJsonMapper(options: ClaudeMapperOptions = {}): ProtocolMapper {
  const askTool = options.askTool ?? "mcp__factory__ask";
  const outputLimit = options.outputLimit ?? 64 * 1024;
  const blockCounts = new Map<string, number>();
  const tools = new Map<string, { name: string; kind: ToolKind; input: Rec }>();
  let streamMessageId: string | undefined;
  let model: string | undefined;

  const known = (events: HarnessEventBody[], terminal?: Terminal): MappedRecord =>
    terminal ? { known: true, events, terminal } : { known: true, events };

  const mapSystem = (rec: Rec): MappedRecord => {
    const subtype = str(rec.subtype);
    if (subtype === "init") {
      model = str(rec.model) ?? model;
      const sessionId = str(rec.session_id);
      if (!sessionId) return known([]);
      const body: HarnessEventBody = {
        type: "session.started",
        sessionId,
        ...opt("model", str(rec.model)),
        ...opt("cwd", str(rec.cwd)),
        ...opt("permissionMode", str(rec.permissionMode)),
        ...opt("harnessVersion", str(rec.claude_code_version)),
        ...(Array.isArray(rec.tools) ? { tools: rec.tools.filter(isString) } : {}),
        ...(Array.isArray(rec.mcp_servers)
          ? {
              mcpServers: rec.mcp_servers.filter(isRecord).map((s) => ({
                name: str(s.name) ?? "",
                status: str(s.status) ?? "unknown",
              })),
            }
          : {}),
      };
      return known([body]);
    }
    if (subtype === "api_retry") {
      const status = num(rec.error_status);
      const kind = str(rec.error) ?? "unknown";
      const code: HarnessErrorCode =
        status === 429 || kind === "rate_limit" ? "rate_limited" : "api_error";
      return known([
        {
          type: "error",
          error: harnessError(
            code,
            `model API ${kind}${status ? ` (${status})` : ""}; harness retry ${num(rec.attempt) ?? "?"} of ${num(rec.max_retries) ?? "?"}`,
            { fatal: false, retryable: true, ...(status ? { status } : {}) },
          ),
        },
      ]);
    }
    if (subtype && IGNORED_SYSTEM_SUBTYPES.has(subtype)) return known([]);
    return { known: false, events: [] };
  };

  const mapStreamEvent = (rec: Rec): MappedRecord => {
    const event = rec.event;
    if (!isRecord(event)) return known([]);
    const type = str(event.type);
    if (type === "message_start" && isRecord(event.message)) {
      streamMessageId = str(event.message.id);
      return known([]);
    }
    if (type === "content_block_delta" && isRecord(event.delta) && streamMessageId) {
      const index = num(event.index) ?? 0;
      const messageId = `${streamMessageId}#${index}`;
      const deltaType = str(event.delta.type);
      if (deltaType === "text_delta") {
        const text = str(event.delta.text) ?? "";
        return known(text ? [{ type: "message.delta", messageId, channel: "text", text }] : []);
      }
      if (deltaType === "thinking_delta") {
        const text = str(event.delta.thinking) ?? "";
        return known(
          text ? [{ type: "message.delta", messageId, channel: "reasoning", text }] : [],
        );
      }
    }
    return known([]);
  };

  const mapAssistant = (rec: Rec): MappedRecord => {
    const message = rec.message;
    if (!isRecord(message)) return known([]);
    const messageId = str(message.id) ?? "unknown";
    if (str(message.model) && message.model !== "<synthetic>") model = str(message.model);
    const parentCallId = str(rec.parent_tool_use_id);
    const events: HarnessEventBody[] = [];
    const content = Array.isArray(message.content) ? message.content : [];
    for (const block of content) {
      if (!isRecord(block)) continue;
      const index = blockCounts.get(messageId) ?? 0;
      blockCounts.set(messageId, index + 1);
      const id = `${messageId}#${index}`;
      switch (block.type) {
        case "text": {
          // `<synthetic>` messages are Claude Code's own error text; the result carries the error.
          const text = message.model === "<synthetic>" ? "" : (str(block.text) ?? "");
          if (text)
            events.push({ type: "message.completed", messageId: id, channel: "text", text });
          break;
        }
        case "thinking": {
          const text = str(block.thinking) ?? "";
          if (text)
            events.push({ type: "message.completed", messageId: id, channel: "reasoning", text });
          break;
        }
        case "tool_use": {
          const callId = str(block.id);
          const name = str(block.name);
          if (!callId || !name) break;
          const input = isRecord(block.input) ? block.input : {};
          const kind = name === askTool ? "question" : classifyClaudeTool(name);
          tools.set(callId, { name, kind, input });
          events.push({
            type: "tool.started",
            callId,
            name,
            kind,
            input,
            ...opt("parentCallId", parentCallId),
          });
          if (kind === "question") {
            events.push({
              type: "question.asked",
              questionId: callId,
              text: str(input.question) ?? str(input.text) ?? JSON.stringify(input),
            });
          }
          if (name === "TodoWrite" && Array.isArray(input.todos)) {
            events.push({
              type: "plan.updated",
              items: input.todos.filter(isRecord).map((t) => ({
                text: str(t.content) ?? "",
                done: t.status === "completed",
              })),
            });
          }
          break;
        }
        default:
          break;
      }
    }
    return known(events);
  };

  const mapUser = (rec: Rec): MappedRecord => {
    const message = rec.message;
    if (!isRecord(message) || !Array.isArray(message.content)) return known([]);
    const events: HarnessEventBody[] = [];
    const toolUseResult = isRecord(rec.tool_use_result) ? rec.tool_use_result : undefined;
    for (const block of message.content) {
      if (!isRecord(block) || block.type !== "tool_result") continue;
      const callId = str(block.tool_use_id);
      if (!callId) continue;
      const tool = tools.get(callId);
      const name = tool?.name ?? "unknown";
      const failed = block.is_error === true;
      const full = toolResultText(block.content);
      const truncated = full.length > outputLimit;
      events.push({
        type: "tool.completed",
        callId,
        name,
        status: failed ? "error" : "ok",
        output: truncated ? full.slice(0, outputLimit) : full,
        ...(truncated ? { truncated: true } : {}),
      });
      if (tool?.kind === "command") {
        events.push({
          type: "command.executed",
          callId,
          command: str(tool.input.command) ?? "",
          exitCode: null,
          status: failed ? "failed" : "completed",
        });
      }
      if (tool?.kind === "file_change" && !failed) {
        const path = str(tool.input.file_path) ?? str(tool.input.notebook_path);
        if (path) {
          events.push({
            type: "file.changed",
            callId,
            path,
            kind: fileChangeKind(name, toolUseResult),
          });
        }
      }
    }
    return known(events);
  };

  const mapResult = (rec: Rec): MappedRecord => {
    const events: HarnessEventBody[] = [];
    const denials = Array.isArray(rec.permission_denials) ? rec.permission_denials : [];
    for (const denial of denials) {
      if (!isRecord(denial)) continue;
      events.push({
        type: "permission.requested",
        requestId: str(denial.tool_use_id) ?? "unknown",
        tool: str(denial.tool_name) ?? "unknown",
        input: denial.tool_input ?? null,
        resolution: {
          decision: "deny",
          decidedBy: "harness",
          reason: "denied by the permission mode and allowlist set at spawn",
        },
      });
    }
    const usage = isRecord(rec.usage) ? claudeUsage(rec.usage) : undefined;
    const costUsd = num(rec.total_cost_usd);
    // modelUsage also lists helper models (Haiku for background work); the session model comes first.
    const resultModel = model ?? firstKey(rec.modelUsage);
    const sessionId = str(rec.session_id);
    const subtype = str(rec.subtype) ?? "";
    const isError = rec.is_error === true || subtype !== "success";
    const text = str(rec.result);
    const base = {
      ...(usage ? { usage } : {}),
      ...(costUsd !== undefined ? { cost: { usd: costUsd, source: "reported" as const } } : {}),
      ...opt("model", resultModel),
      ...opt("sessionId", sessionId),
    };
    if (!isError) {
      return known(events, { status: "completed", ...base, ...opt("result", text) });
    }
    const errors = Array.isArray(rec.errors) ? rec.errors.filter(isString) : [];
    const apiStatus = num(rec.api_error_status);
    const message = text ?? (errors.length ? errors.join("; ") : `result subtype ${subtype}`);
    const code = claudeErrorCode(subtype, apiStatus, str(rec.terminal_reason));
    return known(events, {
      status: "failed",
      ...base,
      error: harnessError(code, message, {
        retryable: code === "rate_limited" || code === "api_error",
        ...(apiStatus ? { status: apiStatus } : {}),
      }),
    });
  };

  return {
    map(rec) {
      switch (rec.type) {
        case "system":
          return mapSystem(rec);
        case "stream_event":
          return mapStreamEvent(rec);
        case "assistant":
          return mapAssistant(rec);
        case "user":
          return mapUser(rec);
        case "result":
          return mapResult(rec);
        default:
          return IGNORED_TYPES.has(rec.type) ? known([]) : { known: false, events: [] };
      }
    },
  };
}

export function classifyClaudeTool(name: string): ToolKind {
  if (name.startsWith("mcp__")) return "mcp";
  switch (name) {
    case "Bash":
      return "command";
    case "Read":
    case "NotebookRead":
      return "file_read";
    case "Edit":
    case "MultiEdit":
    case "Write":
    case "NotebookEdit":
      return "file_change";
    case "Glob":
    case "Grep":
    case "LS":
      return "search";
    case "WebFetch":
    case "WebSearch":
      return "web";
    case "Task":
    case "Agent":
      return "subagent";
    case "TodoWrite":
    case "ExitPlanMode":
      return "plan";
    default:
      return "other";
  }
}

/** Anthropic counts cache reads and writes outside `input_tokens`; we fold them in. */
export function claudeUsage(u: Rec): Usage {
  const input = num(u.input_tokens) ?? 0;
  const cacheWrite = num(u.cache_creation_input_tokens) ?? 0;
  const cacheRead = num(u.cache_read_input_tokens) ?? 0;
  const details = isRecord(u.output_tokens_details) ? u.output_tokens_details : undefined;
  return {
    inputTokens: input + cacheWrite + cacheRead,
    outputTokens: num(u.output_tokens) ?? 0,
    cacheReadTokens: cacheRead,
    cacheWriteTokens: cacheWrite,
    reasoningTokens: num(details?.thinking_tokens) ?? 0,
  };
}

function claudeErrorCode(
  subtype: string,
  apiStatus: number | undefined,
  terminalReason: string | undefined,
): HarnessErrorCode {
  if (subtype === "error_max_turns") return "max_turns";
  if (subtype === "error_max_budget_usd") return "budget_exceeded";
  if (apiStatus === 401 || apiStatus === 403) return "auth_failed";
  if (apiStatus === 429) return "rate_limited";
  if (terminalReason === "api_error" || (apiStatus !== undefined && apiStatus >= 500)) {
    return "api_error";
  }
  return "harness_error";
}

function fileChangeKind(name: string, toolUseResult: Rec | undefined): FileChangeKind {
  if (name === "Write" && toolUseResult?.type === "create") return "add";
  return "update";
}

function toolResultText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter(isRecord)
    .map((part) =>
      part.type === "text" ? (str(part.text) ?? "") : `[${str(part.type) ?? "part"}]`,
    )
    .join("\n");
}

function firstKey(value: unknown): string | undefined {
  if (!isRecord(value)) return undefined;
  return Object.keys(value)[0];
}
