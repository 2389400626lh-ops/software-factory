/**
 * An agent's transcript, by turn. The transcript blob holds harness events as JSON lines (the
 * normalized events of packages/harness: `turn.started`, messages, tool calls, permission
 * decisions, usage, `turn.completed`), each with its `turn` and `seq`. This reads them
 * defensively: a line that isn't such an event is counted and skipped, never trusted.
 */

export type TranscriptStep =
  | { kind: "message"; channel: "text" | "reasoning"; text: string }
  | {
      kind: "tool";
      callId: string;
      name: string;
      toolKind: string;
      /** The call's input, as one line */
      input: string;
      status: "running" | "ok" | "error" | "denied" | "cancelled";
      output?: string;
      truncated?: boolean;
    }
  | { kind: "permission"; tool: string; input: string; decision: "allow" | "deny"; reason: string }
  | { kind: "question"; text: string }
  | { kind: "error"; code: string; message: string }
  | { kind: "note"; text: string };

export type TranscriptTurn = {
  turn: number;
  status: "running" | "completed" | "failed" | "interrupted";
  steps: TranscriptStep[];
  /** The agent's closing words for the turn */
  result?: string;
  /** Null when the harness reported no cost */
  costUsd?: number | null;
  inputTokens?: number;
  outputTokens?: number;
  model?: string;
  filesChanged: string[];
  /** This turn continued an earlier session */
  resumed?: boolean;
};

export type Transcript = {
  turns: TranscriptTurn[];
  /** Lines that were not harness events */
  skipped: number;
  costUsd: number;
  inputTokens: number;
  outputTokens: number;
};

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);
const str = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);
const num = (v: unknown): number | undefined =>
  typeof v === "number" && Number.isFinite(v) ? v : undefined;

/** A tool input in one line: the command, the path or the pattern when there is one. */
export function inputLine(input: unknown): string {
  if (typeof input === "string") return input;
  if (!isObject(input)) return input === undefined || input === null ? "" : JSON.stringify(input);
  for (const key of ["command", "pattern", "query", "url", "path", "file_path"]) {
    const v = str(input[key]);
    if (v !== undefined) {
      const extra = key === "pattern" && str(input.path) ? ` in ${str(input.path)}` : "";
      return `${v}${extra}`;
    }
  }
  return JSON.stringify(input);
}

function events(text: string): { list: Record<string, unknown>[]; skipped: number } {
  const trimmed = text.trim();
  let raw: unknown[] = [];
  let skipped = 0;
  if (trimmed.startsWith("[")) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (Array.isArray(parsed)) raw = parsed;
    } catch {
      skipped = 1;
    }
  } else {
    for (const line of trimmed.split("\n")) {
      if (line.trim() === "") continue;
      try {
        raw.push(JSON.parse(line));
      } catch {
        skipped++;
      }
    }
  }
  const list: Record<string, unknown>[] = [];
  for (const e of raw) {
    if (isObject(e) && typeof e.type === "string" && num(e.turn) !== undefined) list.push(e);
    else skipped++;
  }
  list.sort((a, b) => (num(a.seq) ?? 0) - (num(b.seq) ?? 0));
  return { list, skipped };
}

export function parseTranscript(text: string): Transcript {
  const { list, skipped } = events(text);
  const turns = new Map<number, TranscriptTurn>();
  const deltas = new Map<
    string,
    { turn: TranscriptTurn; step: TranscriptStep & { kind: "message" } }
  >();
  const turnOf = (n: number): TranscriptTurn => {
    let t = turns.get(n);
    if (!t) {
      t = { turn: n, status: "running", steps: [], filesChanged: [] };
      turns.set(n, t);
    }
    return t;
  };
  for (const e of list) {
    const t = turnOf(e.turn as number);
    switch (e.type) {
      case "turn.started":
        if (str(e.resumeSessionId)) t.resumed = true;
        break;
      case "session.started": {
        const model = str(e.model);
        if (model) t.model = model;
        const tools = Array.isArray(e.tools) ? e.tools.filter((x) => typeof x === "string") : [];
        t.steps.push({
          kind: "note",
          text: `Session started${model ? ` on ${model}` : ""}${tools.length > 0 ? ` with ${tools.join(", ")}` : ""}`,
        });
        break;
      }
      case "message.delta": {
        const id = str(e.messageId) ?? "";
        const known = deltas.get(id);
        if (known) known.step.text += str(e.text) ?? "";
        else {
          const step = {
            kind: "message" as const,
            channel: e.channel === "reasoning" ? ("reasoning" as const) : ("text" as const),
            text: str(e.text) ?? "",
          };
          t.steps.push(step);
          deltas.set(id, { turn: t, step });
        }
        break;
      }
      case "message.completed": {
        const known = deltas.get(str(e.messageId) ?? "");
        // The completed message is the whole text: it replaces what the deltas built up
        if (known) known.step.text = str(e.text) ?? known.step.text;
        else
          t.steps.push({
            kind: "message",
            channel: e.channel === "reasoning" ? "reasoning" : "text",
            text: str(e.text) ?? "",
          });
        break;
      }
      case "tool.started":
        t.steps.push({
          kind: "tool",
          callId: str(e.callId) ?? "",
          name: str(e.name) ?? "tool",
          toolKind: str(e.kind) ?? "other",
          input: inputLine(e.input),
          status: "running",
        });
        break;
      case "tool.completed": {
        const call = t.steps.findLast(
          (s): s is TranscriptStep & { kind: "tool" } => s.kind === "tool" && s.callId === e.callId,
        );
        if (!call) break;
        const status = str(e.status);
        call.status =
          status === "ok" || status === "error" || status === "denied" || status === "cancelled"
            ? status
            : "error";
        const output = str(e.output);
        if (output) call.output = output;
        if (e.truncated === true) call.truncated = true;
        break;
      }
      case "file.changed": {
        const path = str(e.path);
        if (path && !t.filesChanged.includes(path)) t.filesChanged.push(path);
        break;
      }
      case "plan.updated": {
        const items = Array.isArray(e.items) ? e.items.filter(isObject) : [];
        const done = items.filter((i) => i.done === true).length;
        t.steps.push({ kind: "note", text: `Plan updated: ${done} of ${items.length} steps done` });
        break;
      }
      case "question.asked":
        t.steps.push({ kind: "question", text: str(e.text) ?? "" });
        break;
      case "permission.requested": {
        const r = isObject(e.resolution) ? e.resolution : {};
        t.steps.push({
          kind: "permission",
          tool: str(e.tool) ?? "tool",
          input: inputLine(e.input),
          decision: r.decision === "allow" ? "allow" : "deny",
          reason: str(r.reason) ?? "",
        });
        break;
      }
      case "error": {
        const err = isObject(e.error) ? e.error : {};
        t.steps.push({
          kind: "error",
          code: str(err.code) ?? "error",
          message: str(err.message) ?? "",
        });
        break;
      }
      case "turn.completed": {
        const status = str(e.status);
        t.status = status === "failed" || status === "interrupted" ? status : "completed";
        const result = str(e.result);
        if (result) t.result = result;
        const usage = isObject(e.usage) ? e.usage : {};
        const cost = isObject(e.cost) ? e.cost : {};
        const input = num(usage.inputTokens);
        const output = num(usage.outputTokens);
        if (input !== undefined) t.inputTokens = input;
        if (output !== undefined) t.outputTokens = output;
        t.costUsd = num(cost.usd) ?? null;
        // A call the harness left open is closed here, as the driver's rules say
        for (const s of t.steps)
          if (s.kind === "tool" && s.status === "running") s.status = "cancelled";
        break;
      }
      default:
        break;
    }
  }
  const ordered = [...turns.values()].sort((a, b) => a.turn - b.turn);
  return {
    turns: ordered,
    skipped,
    costUsd: +ordered.reduce((s, t) => s + (t.costUsd ?? 0), 0).toFixed(4),
    inputTokens: ordered.reduce((s, t) => s + (t.inputTokens ?? 0), 0),
    outputTokens: ordered.reduce((s, t) => s + (t.outputTokens ?? 0), 0),
  };
}

/* ------------------------------------------------------------------ one per stage attempt */

/**
 * One stage attempt's key, and its name in words. A fanout's branches share their stage's id and
 * attempt, so the branch is part of both.
 */
export const attemptKey = (s: { stageId: string; attempt: number; branch?: string }): string =>
  `${s.stageId}#${s.attempt}${s.branch ? `@${s.branch}` : ""}`;

export const attemptName = (s: { stageId: string; attempt: number; branch?: string }): string =>
  `${s.stageId}${s.branch ? ` · branch ${s.branch}` : ""}${s.attempt > 1 ? ` · attempt ${s.attempt}` : ""}`;

/** One agent stage attempt and its transcript, when it recorded one. */
export type AttemptTranscript = {
  stageId: string;
  attempt: number;
  /** A fanout branch's attempt */
  branch?: string;
  /** The transcript blob; absent while the attempt runs, or when its worker died before writing it */
  hash?: string;
  harness?: string;
  model?: string;
  state?: "running" | "succeeded" | "failed" | "canceled";
  /** The worker stopped renewing its lease (the run is `stalled`) */
  stalled?: boolean;
};

type Attempt = {
  stageId: string;
  attempt: number;
  branch?: string;
  harness?: string;
  model?: string;
  state: "running" | "succeeded" | "failed" | "canceled";
  leaseExpiredAt?: number;
};

/**
 * Every agent stage attempt with its transcript (`RunDetailResponse.transcripts`), in the order
 * the attempts started; a transcript whose attempt the events don't show comes after, in the
 * server's order. A stage attempt holds at most one transcript: the first the server lists.
 */
export function attemptTranscripts(
  transcripts: readonly { stageId: string; attempt: number; branch?: string; hash: string }[],
  attempts: readonly Attempt[] = [],
): AttemptTranscript[] {
  // A fanout's branches share their stage's id and attempt: each has its own transcript
  const key = attemptKey;
  const byAttempt = new Map<string, string>();
  for (const t of transcripts) if (!byAttempt.has(key(t))) byAttempt.set(key(t), t.hash);
  const out: AttemptTranscript[] = attempts.map((a) => {
    const hash = byAttempt.get(key(a));
    return {
      stageId: a.stageId,
      attempt: a.attempt,
      ...(a.branch ? { branch: a.branch } : {}),
      state: a.state,
      ...(hash ? { hash } : {}),
      ...(a.harness ? { harness: a.harness } : {}),
      ...(a.model ? { model: a.model } : {}),
      ...(a.leaseExpiredAt !== undefined ? { stalled: true } : {}),
    };
  });
  const seen = new Set(out.map(key));
  for (const t of transcripts)
    if (!seen.has(key(t))) {
      seen.add(key(t));
      out.push({
        stageId: t.stageId,
        attempt: t.attempt,
        ...(t.branch ? { branch: t.branch } : {}),
        hash: t.hash,
      });
    }
  return out;
}
