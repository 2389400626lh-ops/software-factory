import { writeFileSync } from "node:fs";
import { createInterface } from "node:readline";

const send = (frame) => console.log(JSON.stringify({ jsonrpc: "2.0", ...frame }));
const reply = (id, result) => send({ id, result });
const sessionId = "session-fixture";
const update = (update) => send({ method: "session/update", params: { sessionId, update } });
const scenario = process.env.SCENARIO;
if (scenario === "hang_ignoring_signals") process.on("SIGTERM", () => {});
let loaded = false;
let initialized = false;
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params, result } = JSON.parse(line);
  if (method === "initialize") {
    if (params.protocolVersion !== 1 || process.env.HOME !== process.env.EXPECT_HOME)
      process.exit(64);
    initialized = true;
    reply(id, { protocolVersion: 1, agentCapabilities: { loadSession: true } });
  } else if (!initialized) process.exit(65);
  else if (method === "session/load") {
    if (params.sessionId !== sessionId) process.exit(65);
    loaded = true;
    update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "old turn" } });
    reply(id, {});
  } else if (method === "session/new") reply(id, { sessionId });
  else if (method === "session/prompt") {
    if (params.sessionId !== sessionId || (params.prompt[0].text === "again" && !loaded))
      process.exit(65);
    if (scenario === "crash") process.exit(1);
    if (scenario === "error_result") {
      send({ id, error: { code: -32000, message: "fixture error" } });
      continue;
    }
    if (["hang", "hang_ignoring_signals", "stall"].includes(scenario)) continue;
    if (scenario === "malformed") console.log("not a frame");
    send({
      id: 91,
      method: "session/request_permission",
      params: {
        sessionId,
        toolCall: { name: "Write", toolCallId: "test" },
        options: [
          { optionId: "a", kind: "allow_once" },
          { optionId: "r", kind: "reject_once" },
        ],
      },
    });
  } else if (!method && id === 91) {
    if (result.outcome.optionId !== "r") process.exit(65);
    send({
      id: 92,
      method: "session/request_permission",
      params: {
        sessionId,
        toolCall: { name: "Read", toolCallId: "file" },
        options: [{ optionId: "a", kind: "allow_once" }],
      },
    });
  } else if (!method && id === 92) {
    if (result.outcome.optionId !== "a") process.exit(65);
    for (const [toolCallId, kind, rawInput] of [
      ["edit", "edit", { path: "hello.txt" }],
      ["shell", "execute", { command: "cat hello.txt" }],
    ]) {
      update({
        sessionUpdate: "tool_call",
        toolCallId,
        kind,
        title: kind,
        rawInput,
        status: "pending",
      });
      update({
        sessionUpdate: "tool_call_update",
        toolCallId,
        status: "completed",
        rawOutput: "ok",
      });
    }
    update({
      sessionUpdate: "agent_thought_chunk",
      content: { type: "text", text: "test-only-redaction" },
    });
    update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "hello" } });
    update({ sessionUpdate: "usage_update", used: 22, size: 1024 });
    reply(3, { stopReason: "end_turn", usage: { inputTokens: 15, outputTokens: 3 } });
  } else if (method === "session/cancel" && scenario !== "hang_ignoring_signals") {
    writeFileSync(process.env.EXPECT_HOME + "/cancel", "ok");
    reply(3, { stopReason: "cancelled" });
  }
}
