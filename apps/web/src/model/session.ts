/**
 * Joining a running agent attempt (ADR-0020 §5): its live harness events as lines a person reads,
 * and whether the viewer may send it guidance now. A fanout runs one attempt per branch: the run's
 * stream carries every running branch's events, each line names its branch, and live guidance goes
 * to every running branch alike, as the coordinator sends it.
 *
 * The stream (`TEAM_API_ROUTES.runSession`) has no resume: a new connection gets the last events
 * the coordinator holds for the lease, then live ones. So events are deduplicated here by their
 * lease and `seq`, which only grows within a lease, and a jump in `seq` is said as a gap (the
 * coordinator dropped events). What the stream shows is a view; the transcript recorded when the
 * attempt ends is the evidence.
 *
 * Pure: no I/O, no React. Every event is read defensively: only its known fields are used.
 */
import type { SessionEvent } from "@agentrail/contracts";
import type { Capabilities } from "../data/client.ts";
import type { StreamState } from "../data/sse.ts";
import { inputLine } from "./transcript.ts";
import type { RunDetail, StageRun } from "./types.ts";

/** Live guidance is at most this long (api.ts, `guide` with `live`). */
export const GUIDANCE_MAX = 4000;

/** Lines kept on screen; the oldest go first. The coordinator holds at most 1,000 per lease. */
export const SESSION_LINES = 400;

export type LiveMode = "interrupt" | "next_turn";

export type SessionLineKind =
  | "text"
  | "reasoning"
  | "tool"
  | "turn"
  | "question"
  | "permission"
  | "error"
  | "file"
  | "note"
  | "gap";

export type SessionLine = {
  /** Unique on screen: the lease and what the line is about */
  key: string;
  leaseId: string;
  /** The stage attempt, in words: `implement`, `implement · branch b2 · attempt 2` */
  stage: string;
  /** The fanout branch the line came from (`stage.branch`), when it came from one */
  branch?: string;
  at: number;
  kind: SessionLineKind;
  text: string;
  /** A tool call's state */
  status?: "running" | "ok" | "error" | "denied" | "cancelled";
};

export type SessionLog = {
  lines: SessionLine[];
  /** The highest `seq` seen per lease */
  seen: Record<string, number>;
  /** Events the coordinator dropped, as far as the `seq` jumps tell */
  missed: number;
};

export const emptySessionLog = (): SessionLog => ({ lines: [], seen: {}, missed: 0 });

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);
const str = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);
const clip = (s: string, n = 600) => (s.length > n ? `${s.slice(0, n)}…` : s);

const stageName = (s: SessionEvent["stage"]): string =>
  `${s.id}${s.branch ? ` · branch ${s.branch}` : ""}${s.attempt > 1 ? ` · attempt ${s.attempt}` : ""}`;

const TOOL_STATUS = new Set(["ok", "error", "denied", "cancelled"]);

/** A well-formed `SessionEvent`, or undefined: what arrives over the stream is checked here. */
export function asSessionEvent(v: unknown): SessionEvent | undefined {
  if (!isObject(v)) return undefined;
  const stage = v.stage;
  if (
    typeof v.runId !== "string" ||
    typeof v.leaseId !== "string" ||
    typeof v.seq !== "number" ||
    !Number.isSafeInteger(v.seq) ||
    typeof v.at !== "string" ||
    !isObject(stage) ||
    typeof stage.id !== "string" ||
    typeof stage.attempt !== "number" ||
    !isObject(v.event) ||
    typeof v.event.type !== "string"
  )
    return undefined;
  return v as SessionEvent;
}

/**
 * Adds one event to the log, returning a new log. A repeat (its lease's `seq` already seen) changes
 * nothing; a jump in `seq` adds a line saying how many events were dropped.
 */
export function addSessionEvent(
  log: SessionLog,
  e: SessionEvent,
  limit = SESSION_LINES,
): SessionLog {
  const last = log.seen[e.leaseId];
  if (last !== undefined && e.seq <= last) return log;
  const lines = [...log.lines];
  let missed = log.missed;
  const at = Date.parse(e.at) || 0;
  const stage = stageName(e.stage);
  const branch = typeof e.stage.branch === "string" ? e.stage.branch : undefined;
  const base = { leaseId: e.leaseId, stage, at, ...(branch === undefined ? {} : { branch }) };
  if (last !== undefined && e.seq > last + 1) {
    const n = e.seq - last - 1;
    missed += n;
    lines.push({
      ...base,
      key: `${e.leaseId}:gap:${e.seq}`,
      kind: "gap",
      text: `${n} ${n === 1 ? "event" : "events"} didn't arrive (the factory drops live events when it falls behind; the transcript keeps them all)`,
    });
  }
  const ev = e.event as Record<string, unknown>;
  const turn = typeof ev.turn === "number" ? ev.turn : undefined;
  const key = (what: string) => `${e.leaseId}:${what}`;
  const find = (k: string) => lines.findIndex((l) => l.key === k);
  const put = (line: SessionLine) => {
    const i = find(line.key);
    if (i >= 0) lines[i] = line;
    else lines.push(line);
  };
  switch (ev.type) {
    case "turn.started":
      put({
        ...base,
        key: key(`turn:${turn ?? e.seq}:start`),
        kind: "turn",
        text: `Turn ${turn ?? "?"} started${str(ev.resumeSessionId) ? ", continuing the session" : ""}`,
      });
      break;
    case "turn.completed": {
      const status = str(ev.status) ?? "completed";
      put({
        ...base,
        key: key(`turn:${turn ?? e.seq}:end`),
        kind: "turn",
        text: `Turn ${turn ?? "?"} ${status === "interrupted" ? "was interrupted" : status === "failed" ? "failed" : "ended"}`,
      });
      for (const l of lines)
        if (l.leaseId === e.leaseId && l.kind === "tool" && l.status === "running")
          l.status = "cancelled";
      break;
    }
    case "message.delta":
    case "message.completed": {
      const id = str(ev.messageId) ?? `${e.seq}`;
      const k = key(`msg:${id}`);
      const i = find(k);
      const text = str(ev.text) ?? "";
      const kind: SessionLineKind = ev.channel === "reasoning" ? "reasoning" : "text";
      const prior = i >= 0 ? lines[i] : undefined;
      if (prior && ev.type === "message.delta")
        lines[i as number] = { ...prior, text: clip(prior.text + text, 4000) };
      else put({ ...base, key: k, kind, text: clip(text, 4000) });
      break;
    }
    case "tool.started": {
      const name = str(ev.name) ?? "tool";
      const input = inputLine(ev.input);
      put({
        ...base,
        key: key(`tool:${str(ev.callId) ?? e.seq}`),
        kind: "tool",
        text: clip(input ? `${name}: ${input}` : name, 300),
        status: "running",
      });
      break;
    }
    case "tool.completed": {
      const i = find(key(`tool:${str(ev.callId) ?? ""}`));
      const prior = i >= 0 ? lines[i] : undefined;
      const status = str(ev.status) ?? "error";
      if (prior)
        lines[i] = {
          ...prior,
          status: TOOL_STATUS.has(status) ? (status as SessionLine["status"]) : "error",
        };
      break;
    }
    case "question.asked":
      put({ ...base, key: key(`q:${e.seq}`), kind: "question", text: clip(str(ev.text) ?? "") });
      break;
    case "permission.requested": {
      const r = isObject(ev.resolution) ? ev.resolution : {};
      put({
        ...base,
        key: key(`perm:${e.seq}`),
        kind: "permission",
        text: `${r.decision === "allow" ? "Allowed" : "Denied"} ${str(ev.tool) ?? "a tool"}${str(r.reason) ? `: ${str(r.reason)}` : ""}`,
      });
      break;
    }
    case "file.changed":
      put({
        ...base,
        key: key(`file:${e.seq}`),
        kind: "file",
        text: `Changed ${str(ev.path) ?? "a file"}`,
      });
      break;
    case "error": {
      const err = isObject(ev.error) ? ev.error : {};
      put({
        ...base,
        key: key(`err:${e.seq}`),
        kind: "error",
        text: clip(`${str(err.code) ?? "error"}: ${str(err.message) ?? ""}`),
      });
      break;
    }
    case "session.started":
      put({
        ...base,
        key: key(`session:${e.seq}`),
        kind: "note",
        text: `Session started${str(ev.model) ? ` on ${str(ev.model)}` : ""}`,
      });
      break;
    case "plan.updated": {
      const items = Array.isArray(ev.items) ? ev.items.filter(isObject) : [];
      put({
        ...base,
        key: key(`plan:${e.seq}`),
        kind: "note",
        text: `Plan updated: ${items.filter((i) => i.done === true).length} of ${items.length} steps done`,
      });
      break;
    }
    default:
      // Usage and other bookkeeping: nothing a person reads live
      break;
  }
  return {
    lines: lines.length > limit ? lines.slice(lines.length - limit) : lines,
    seen: { ...log.seen, [e.leaseId]: e.seq },
    missed,
  };
}

/* ------------------------------------------------------------------ previews */

/**
 * A preview's URL as a link people may open, or undefined: only `https:` and `http:` (a tailnet
 * name, or loopback in solo mode), never a scheme a browser would run or hand to another app.
 */
export function safePreviewUrl(url: string): string | undefined {
  try {
    const u = new URL(url);
    return u.protocol === "https:" || u.protocol === "http:" ? u.href : undefined;
  } catch {
    return undefined;
  }
}

/* ------------------------------------------------------------------ the attempt and its state */

/**
 * The run's agent attempts running now, oldest first: its own, or each running branch of its
 * fanout. Never a stalled one (its lease expired) or an ended one.
 */
export function runningAttempts(run: Pick<RunDetail, "stageRuns" | "state">): StageRun[] {
  if (run.state !== "running") return [];
  // The newest attempt of each stage and branch: an older one still marked running is not live.
  const newest = new Map<string, StageRun>();
  for (const r of run.stageRuns ?? [])
    if (r.kind === "agent") newest.set(`${r.stageId}\u0000${r.branch ?? ""}`, r);
  return [...newest.values()].filter(
    (r) => r.state === "running" && r.leaseExpiredAt === undefined,
  );
}

/** What changes when the attempts running now change: the stream is reopened for them. */
export const runningKey = (attempts: readonly StageRun[]): string | undefined =>
  attempts.length === 0
    ? undefined
    : attempts.map((a) => a.leaseId ?? `${a.stageId}:${a.branch ?? ""}:${a.attempt}`).join(" ");

export type SessionState = "connecting" | "live" | "reconnecting" | "offline" | "ended";

/**
 * What the session panel says. The stream ends when the lease does, and the browser would only
 * reconnect to an empty stream: so it is "ended" as soon as the run has no running attempt, whatever
 * the stream says.
 */
export function sessionState(running: boolean, stream: StreamState): SessionState {
  return running ? stream : "ended";
}

export const SESSION_STATE_TEXT: Record<SessionState, string> = {
  connecting: "connecting…",
  live: "live",
  reconnecting: "reconnecting…",
  offline: "offline, retrying",
  ended: "ended",
};

/* ------------------------------------------------------------------ guidance */

export type GuidanceAvailability =
  /** `stages`: every attempt running now, which all get the same guidance */
  { enabled: true; stages: StageRun[] } | { enabled: false; reason: string };

/**
 * May the viewer send live guidance now? Only to a running agent attempt (a fanout's running
 * branches all get it), and only the run's steerers: its requester (`runs.act_own`) or anyone with `runs.act_any`; in solo mode, the owner
 * (ADR-0020 §5). `caps` is the client's capabilities narrowed for this viewer and run.
 */
export function liveGuidance(
  run: Pick<RunDetail, "stageRuns" | "state">,
  caps: Pick<Capabilities, "actions" | "why" | "agents">,
): GuidanceAvailability {
  if (!caps.agents) return { enabled: false, reason: "This factory server runs no agents" };
  if (!caps.actions.has("guide"))
    return {
      enabled: false,
      reason:
        caps.why?.act ??
        "Only the run's requester, or a maintainer, can guide it: watching is open to everyone",
    };
  const stages = runningAttempts(run);
  if (stages.length === 0)
    return {
      enabled: false,
      reason: "Live guidance needs an agent attempt running now; none is",
    };
  return { enabled: true, stages };
}

/** Why a guidance can't be sent as written, or undefined when it can. */
export function guidanceProblem(text: string): string | undefined {
  if (text.trim().length === 0) return "Write the guidance first";
  if (text.length > GUIDANCE_MAX)
    return `At most ${GUIDANCE_MAX.toLocaleString("en")} characters (this is ${text.length.toLocaleString("en")})`;
  return undefined;
}

export const LIVE_MODE_TEXT: Record<LiveMode, { label: string; hint: string }> = {
  next_turn: {
    label: "After its turn",
    hint: "The agent finishes what it is doing, then starts a turn with your guidance.",
  },
  interrupt: {
    label: "Interrupt now",
    hint: "The agent's running turn is stopped and its unfinished work in that turn is lost; it continues with your guidance.",
  },
};

/**
 * What the guidance form says it goes to: the attempt, or, for a fanout, every running branch
 * (the coordinator sends live guidance to all of them alike, so none is steered apart).
 */
export function guidanceTarget(stages: readonly StageRun[]): { label: string; hint?: string } {
  const branches = stages.flatMap((s) => (s.branch === undefined ? [] : [s.branch]));
  const stage = stages[0]?.stageId ?? "the agent";
  if (branches.length === 0) return { label: `Guide ${stage} now` };
  const many = branches.length > 1;
  return {
    label: `Guide ${stage}'s running ${many ? "branches" : "branch"} now`,
    hint: `It goes to every branch of the fanout running now (${branches.join(", ")}), with the same words, so no branch is steered apart from the others.`,
  };
}
