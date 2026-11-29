import type { HarnessCapabilities } from "./capabilities.ts";
import { type HarnessEventBody, harnessError, type ToolKind } from "./events.ts";
import { createExecDriver, type ExecDriverOptions } from "./exec-driver.ts";
import { geminiCapabilities } from "./gemini.ts";
import { isolatedEnv } from "./isolation.ts";
import { createLineSplitter } from "./jsonl.ts";
import { sessionStream } from "./mappers/session-stream.ts";
import { isRecord, num, opt, type Rec, str } from "./mappers/util.ts";
import { decidePermission, ruleMatches } from "./permission.ts";
import type { ProcessRunner, SpawnResult, SpawnSpec } from "./process.ts";
import type { ExecProtocol, InvocationInput } from "./protocols.ts";
import { createSecretGuard } from "./secrets.ts";
import type { ProtocolMapper } from "./turn.ts";

export const acpCapabilities: HarnessCapabilities = {
  ...geminiCapabilities,
  harness: "acp",
  driver: "acp",
  transport: "json-rpc",
  turns: { ...geminiCapabilities.turns, interruptMechanism: "protocol" },
  sessions: { ...geminiCapabilities.sessions, resumeAcrossSandboxes: "none" },
  tools: { ...geminiCapabilities.tools, supportsMcp: false },
  streaming: { ...geminiCapabilities.streaming, reasoning: "delta" },
  usage: { ...geminiCapabilities.usage, reasoningTokens: true },
  approvals: {
    enforcement: "driver",
    liveCallback: true,
    reportsDenials: true,
    toolAllowlist: false,
  },
};
const kinds: Record<string, ToolKind> = {
  read: "file_read",
  edit: "file_change",
  execute: "command",
  search: "search",
  fetch: "web",
};
function updateTool(update: Rec, stream: ReturnType<typeof sessionStream>): HarnessEventBody[] {
  const id = str(update.toolCallId);
  if (!id) return [];
  const events: HarnessEventBody[] = [];
  if (update.sessionUpdate === "tool_call") {
    events.push(
      ...stream.start(
        id,
        str(update.name) ?? str(update.title) ?? "unknown",
        kinds[str(update.kind) ?? ""] ?? "other",
        isRecord(update.rawInput) ? update.rawInput : {},
      ),
    );
  }
  if (update.status === "completed" || update.status === "failed") {
    const location = Array.isArray(update.locations) ? update.locations[0] : undefined;
    const output = update.rawOutput ?? update.content ?? "";
    events.push(
      ...stream.finish(
        id,
        update.status === "failed",
        typeof output === "string" ? output : JSON.stringify(output),
        isRecord(location) ? str(location.path) : undefined,
      ),
    );
  }
  return events;
}
function mapper(): ProtocolMapper {
  const stream = sessionStream();
  return {
    map(rec) {
      const events: HarnessEventBody[] = [];
      switch (rec.type) {
        case "started":
          events.push({ type: "session.started", sessionId: String(rec.id) });
          break;
        case "permission":
          events.push({
            type: "permission.requested",
            requestId: String(rec.id),
            tool: String(rec.tool),
            input: rec.input,
            resolution: {
              decision: rec.allowed ? "allow" : "deny",
              decidedBy: "policy",
              reason: String(rec.reason),
            },
          });
          break;
        case "update": {
          const u = rec.update;
          if (!isRecord(u)) break;
          if (
            u.sessionUpdate === "agent_message_chunk" ||
            u.sessionUpdate === "agent_thought_chunk"
          ) {
            if (
              isRecord(u.content) &&
              u.content.type === "text" &&
              typeof u.content.text === "string"
            )
              events.push(
                ...stream.append(
                  u.sessionUpdate === "agent_message_chunk" ? "text" : "reasoning",
                  u.content.text,
                ),
              );
          } else if (u.sessionUpdate === "tool_call" || u.sessionUpdate === "tool_call_update")
            events.push(...updateTool(u, stream));
          else if (u.sessionUpdate === "usage_update")
            events.push({ type: "raw", rawType: "usage_update", payload: u });
          break;
        }
        case "finished": {
          const usage = rec.usage;
          return {
            known: true,
            events: stream.flush(),
            terminal: {
              status: rec.stopReason === "end_turn" ? "completed" : "failed",
              ...(rec.stopReason === "end_turn"
                ? {}
                : {
                    error: harnessError(
                      "harness_error",
                      str(rec.message) ?? "ACP stopped: " + rec.stopReason,
                    ),
                  }),
              ...opt("result", stream.result()),
              ...(isRecord(usage)
                ? {
                    usage: {
                      inputTokens: num(usage.inputTokens) ?? 0,
                      outputTokens: num(usage.outputTokens) ?? 0,
                      reasoningTokens: num(usage.thoughtTokens) ?? 0,
                      cacheReadTokens: num(usage.cachedReadTokens) ?? 0,
                      cacheWriteTokens: num(usage.cachedWriteTokens) ?? 0,
                    },
                  }
                : {}),
            },
          };
        }
      }
      return { known: true, events };
    },
  };
}

// The runner owns the execution site. Only protocol frames use its live stdin.
// New transports load the native session before prompting and discard load replay.
async function spawnAcp(
  runner: ProcessRunner,
  spawn: SpawnSpec,
  input: InvocationInput,
): Promise<SpawnResult> {
  const { stdin: _prompt, ...command } = spawn;
  const result = await runner.spawn({ ...command, interactiveStdin: true });
  if (!result.ok) return result;
  const child = result.process;
  const write = child.writeStdin?.bind(child);
  if (!write) {
    child.kill("SIGKILL");
    return { ok: false, error: { message: "ACP requires interactive sandbox stdin" } };
  }
  const send = (frame: Rec) => write(JSON.stringify({ jsonrpc: "2.0", ...frame }) + "\n");
  let phase: "initialize" | "session" | "prompt" | "done" = "initialize";
  let sessionId = input.resumeSessionId;
  let cancelling = false;
  const calls = new Map<string, { name: string | undefined; input: unknown }>();
  const encode = (record: unknown) => Buffer.from(JSON.stringify(record) + "\n");
  const session = { cwd: spawn.cwd, mcpServers: [], ...(sessionId ? { sessionId } : {}) };
  function finish(record: Rec) {
    phase = "done";
    child.kill("SIGTERM");
    return encode({ type: "finished", ...record });
  }
  async function handle(line: string) {
    let frame: Rec;
    try {
      const value: unknown = JSON.parse(line);
      if (!isRecord(value) || value.jsonrpc !== "2.0") throw new Error();
      frame = value;
    } catch {
      return Buffer.from("malformed ACP frame\n");
    }
    const params = isRecord(frame.params) ? frame.params : {};
    if (frame.method === "session/update") {
      if (phase !== "prompt" || params.sessionId !== sessionId || !isRecord(params.update)) return;
      const u = params.update;
      if (
        (u.sessionUpdate === "tool_call" || u.sessionUpdate === "tool_call_update") &&
        typeof u.toolCallId === "string"
      ) {
        const previous = calls.get(u.toolCallId);
        calls.set(u.toolCallId, {
          name: str(u.name) ?? previous?.name,
          input: u.rawInput ?? previous?.input,
        });
      }
      return encode({ type: "update", update: u });
    }
    if (frame.method === "session/request_permission" && frame.id != null) {
      const tool = isRecord(params.toolCall) ? params.toolCall : {};
      const prior = calls.get(str(tool.toolCallId) ?? "");
      const name = str(tool.name) ?? prior?.name;
      const args = tool.rawInput ?? prior?.input;
      // ACP permits partial tool updates. A missing argument cannot clear a
      // matching input-scoped deny rule in sandbox-boundary mode.
      const subjectKnown =
        isRecord(args) &&
        ["command", "file_path", "path", "url", "pattern"].some(
          (key) => typeof args[key] === "string",
        );
      const unresolvedDeny =
        name &&
        !subjectKnown &&
        input.spec.permissions.denyTools.some((rule) => {
          const open = rule.indexOf("(");
          return open >= 0 && ruleMatches(rule.slice(0, open), { tool: name, input: null });
        });
      const decision =
        !unresolvedDeny &&
        !cancelling &&
        name &&
        phase === "prompt" &&
        params.sessionId === sessionId
          ? decidePermission(input.spec.permissions, { tool: name, input: args })
          : { decision: "deny", reason: "Tool request cannot be authorized for this session" };
      const options = Array.isArray(params.options) ? params.options.filter(isRecord) : [];
      const option =
        !cancelling &&
        options.find(
          (o) =>
            o.kind === (decision.decision === "allow" ? "allow_once" : "reject_once") &&
            typeof o.optionId === "string",
        );
      await send({
        id: frame.id,
        result: {
          outcome: option
            ? { outcome: "selected", optionId: option.optionId }
            : { outcome: "cancelled" },
        },
      });
      return encode({
        type: "permission",
        id: frame.id,
        tool: name ?? "unknown",
        input: args ?? null,
        allowed: !!option && decision.decision === "allow",
        reason: option ? decision.reason : "No matching one-time permission option",
      });
    }
    if (typeof frame.method === "string") {
      if (frame.id != null)
        await send({ id: frame.id, error: { code: -32601, message: "Unsupported method" } });
      return;
    }
    const expected =
      phase === "initialize" ? 1 : phase === "session" ? 2 : phase === "prompt" ? 3 : undefined;
    if (expected === undefined || frame.id !== expected) return;
    if (isRecord(frame.error))
      return finish({ message: str(frame.error.message) ?? "ACP request failed" });
    const response = frame.result;
    if (!isRecord(response)) return finish({ message: "Invalid ACP response" });
    if (phase === "initialize") {
      if (
        response.protocolVersion !== 1 ||
        (sessionId &&
          (!isRecord(response.agentCapabilities) ||
            response.agentCapabilities.loadSession !== true))
      )
        return finish({
          message: "ACP agent does not support the requested protocol or session loading",
        });
      phase = "session";
      await send({ id: 2, method: sessionId ? "session/load" : "session/new", params: session });
      return;
    }
    if (phase === "session") {
      sessionId ??= str(response.sessionId);
      if (!sessionId) return finish({ message: "ACP agent returned no session ID" });
      phase = "prompt";
      await send({
        id: 3,
        method: "session/prompt",
        params: { sessionId, prompt: [{ type: "text", text: input.prompt }] },
      });
      return encode({ type: "started", id: sessionId });
    }
    return finish({ stopReason: response.stopReason, usage: response.usage });
  }
  async function* stdout() {
    try {
      await send({
        id: 1,
        method: "initialize",
        params: { protocolVersion: 1, clientCapabilities: {} },
      });
      const splitter = createLineSplitter();
      for await (const chunk of child.stdout) {
        for (const line of splitter.push(chunk)) {
          const mapped = await handle(line);
          if (mapped) yield mapped;
        }
      }
      for (const line of splitter.end()) {
        const mapped = await handle(line);
        if (mapped) yield mapped;
      }
    } catch {
      child.kill("SIGKILL");
      yield finish({ message: "ACP transport failed" });
    }
  }
  return {
    ok: true,
    process: {
      ...child,
      stdout: stdout(),
      kill(signal) {
        cancelling = true;
        if (signal === "SIGINT" && sessionId && phase === "prompt")
          void send({ method: "session/cancel", params: { sessionId } }).catch(() =>
            child.kill("SIGTERM"),
          );
        else child.kill(signal);
      },
    },
  };
}
export function createAcpDriver(
  options: Omit<ExecDriverOptions, "protocol"> & {
    command: NonNullable<ExecDriverOptions["command"]>;
  },
) {
  const protocol: ExecProtocol = {
    harness: "acp",
    driverId: "acp",
    binary: options.command.path,
    requiresIsolatedHome: true,
    capabilities: acpCapabilities,
    invocation: ({ spec }) => ({
      args: [],
      env: isolatedEnv(spec),
      stdin: "",
    }),
    spawn: spawnAcp,
    createMapper: mapper,
    stateFiles: () => [],
  };
  return createExecDriver({
    ...options,
    secretGuard: options.secretGuard ?? createSecretGuard(),
    protocol,
  });
}
