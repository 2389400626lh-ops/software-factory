import {
  createClaudeStreamJsonMapper,
  createCodexExecJsonMapper,
  createLineSplitter,
  createTurnTracker,
  DEFAULT_PERMISSION_POLICY,
  type HarnessEvent,
  type HarnessEventBody,
  ZERO_USAGE,
} from "@agentrail/harness";
import { redact } from "./failures.ts";
import type { Telemetry } from "./types.ts";

const limit = 1536 * 1024;
/** Upper bound for the combined transcript of every agent turn in one revision. */
export const TRANSCRIPT_LIMIT = limit;

export interface CaptureTurnOptions {
  /** 1-based turn number within the revision (repair turns follow the first). */
  turn?: number;
  /** Sequence number of this turn's first record, continuing the previous turn. */
  firstSeq?: number;
  /** Bytes still available for this turn's transcript. */
  budget?: number;
}

// Work on decoded strings, including object keys, so escaping cannot hide a credential
// or cause a replacement to consume a JSON delimiter.
export function safeJson(record: unknown): string {
  return JSON.stringify(record, (_key, value: unknown) => {
    if (typeof value === "string") return redact(value);
    if (value && typeof value === "object" && !Array.isArray(value))
      return Object.fromEntries(Object.entries(value).map(([k, v]) => [redact(k), v]));
    return value;
  });
}

export function syntheticTranscript(
  sessionId: string,
  text: string,
  telemetry: Telemetry,
  path?: string,
  failed = false,
  turn = 1,
  firstSeq = 1,
): string {
  const events: HarnessEventBody[] = [
    { type: "turn.started" },
    { type: "session.started", sessionId, ...(telemetry.model && { model: telemetry.model }) },
    {
      type: "message.completed",
      channel: "text",
      messageId: "result",
      text: redact(text).slice(0, 65536),
    },
  ];
  if (path)
    events.push(
      {
        type: "tool.started",
        callId: "edit",
        name: "Write",
        kind: "file_change",
        input: { file_path: path },
      },
      { type: "tool.completed", callId: "edit", name: "Write", status: "ok" },
      { type: "file.changed", callId: "edit", path, kind: "add" },
    );
  events.push({
    type: "turn.completed",
    sessionId,
    status: failed ? "failed" : "completed",
    usage: {
      ...ZERO_USAGE,
      inputTokens: telemetry.inputTokens ?? 0,
      outputTokens: telemetry.outputTokens ?? 0,
    },
    cost: { usd: telemetry.costUsd, source: "reported" },
  });
  return events.map((e, i) => safeJson({ ...e, turn, seq: firstSeq + i })).join("\n");
}

export function captureTurn(
  agent: "claude" | "codex",
  sessionId: string,
  onEvent?: (e: HarnessEvent) => void,
  options: CaptureTurnOptions = {},
) {
  const startedAt = Date.now();
  const turn = options.turn ?? 1;
  const firstSeq = options.firstSeq ?? 1;
  const budget = Math.max(0, Math.min(limit, options.budget ?? limit));
  const tracker = createTurnTracker({
    turn,
    firstSeq,
    mapper: agent === "claude" ? createClaudeStreamJsonMapper() : createCodexExecJsonMapper(),
    permissions: DEFAULT_PERMISSION_POLICY,
    maxMalformedEvents: 0,
  });
  const splitter = createLineSplitter();
  const lines: string[] = [];
  let bytes = 0;
  let structured = false;
  let streamed = false;
  let plain = "";
  let rawDiff = "";
  let model: string | undefined;

  function add(event: HarnessEvent) {
    // A credential may span several text deltas. The completed message contains
    // the whole text and can be redacted before either logging or persistence.
    if (event.type === "message.delta") return;
    if ((event.type === "usage" || event.type === "session.started") && event.model)
      model = redact(event.model).slice(0, 256);
    let line = safeJson({ ...event, seq: firstSeq + lines.length });
    // Reserve room for the terminal record even when omitting large tool payloads.
    if (event.type === "turn.completed" && Buffer.byteLength(line) > 4095)
      line = safeJson({
        type: event.type,
        seq: firstSeq + lines.length,
        turn: event.turn,
        status: event.status,
        usage: event.usage,
        cost: event.cost,
      });
    const size = Buffer.byteLength(line) + 1;
    if (bytes + size <= budget - (event.type === "turn.completed" ? 0 : 4096)) {
      lines.push(line);
      bytes += size;
    }
    onEvent?.(JSON.parse(line) as HarnessEvent);
  }
  tracker.start().forEach(add);

  function feed(line: string) {
    const before = tracker.state.malformedLines;
    const mapped = tracker.line(line);
    if (line.trim() && tracker.state.malformedLines === before) structured = true;
    if (!structured && plain.length < 2 * 1024 * 1024)
      plain += `${line.slice(0, 2 * 1024 * 1024 - plain.length)}\n`;
    if (
      structured &&
      (rawDiff || line.startsWith("diff --git ")) &&
      rawDiff.length < 2 * 1024 * 1024
    )
      rawDiff += `${line.slice(0, 2 * 1024 * 1024 - rawDiff.length)}\n`;
    mapped.events.forEach(add);
  }

  return {
    chunk(data: Uint8Array) {
      streamed = true;
      splitter.push(data).forEach(feed);
    },
    finish(output: string, failed: boolean) {
      if (!streamed) splitter.push(Buffer.from(output)).forEach(feed);
      splitter.end().forEach(feed);
      if (structured)
        tracker
          .finish({ kind: "exited", exit: { code: failed ? 1 : 0, signal: null } })
          .forEach(add);
      const { cost, usage, result, status } = tracker.state;
      const telemetry: Telemetry = {
        harness: agent === "claude" ? "claude-code" : "codex",
        ...(model && { model }),
        activeMs: Math.max(0, Math.round(Date.now() - startedAt)),
        ...(Number.isSafeInteger(usage.inputTokens) &&
          usage.inputTokens >= 0 && { inputTokens: usage.inputTokens }),
        ...(Number.isSafeInteger(usage.outputTokens) &&
          usage.outputTokens >= 0 && { outputTokens: usage.outputTokens }),
        costUsd: cost.usd !== null && Number.isFinite(cost.usd) && cost.usd >= 0 ? cost.usd : 0,
      };
      const transcript = structured
        ? lines.join("\n")
        : syntheticTranscript(sessionId, plain, telemetry, undefined, failed, turn, firstSeq);
      return {
        output: result?.match(/^diff --git /m) ? result : rawDiff || plain || result || output,
        failed: structured && status !== "completed",
        telemetry,
        transcript: Buffer.byteLength(transcript) + 1 <= budget ? transcript : "",
        records: transcript ? transcript.split("\n").length : 0,
      };
    },
  };
}
