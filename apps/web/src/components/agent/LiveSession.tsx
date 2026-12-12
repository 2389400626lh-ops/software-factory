/**
 * Joining a running agent attempt (ADR-0020 §5): its live harness events, and guidance sent into
 * its session as a new turn. Watching is open to everyone who may read the run; guidance only to
 * its steerers (the requester, or a maintainer; the owner in solo mode).
 *
 * A fanout runs one attempt per branch: the panel joins every running branch, each line names its
 * branch, and guidance goes to all of them, as the coordinator sends it.
 *
 * The stream is a view: nothing here is stored, and the transcript recorded when the attempt ends
 * is the evidence. It ends with the last running attempt's lease; the panel then says "ended".
 */
import { type ChangeEvent, useEffect, useMemo, useState } from "react";
import type { RunAction } from "../../data/client.ts";
import { useCaps, useFactory } from "../../data/react.tsx";
import { useHosted } from "../../hosted/context.tsx";
import { clock } from "../../lib/format.ts";
import {
  addSessionEvent,
  emptySessionLog,
  GUIDANCE_MAX,
  guidanceProblem,
  guidanceTarget,
  LIVE_MODE_TEXT,
  type LiveMode,
  liveGuidance,
  runningAttempts,
  runningKey,
  SESSION_STATE_TEXT,
  type SessionLine,
  type SessionLog,
  type SessionState,
  sessionState,
} from "../../model/session.ts";
import type { RunDetail, StageRun } from "../../model/types.ts";
import { Section } from "../bits.tsx";
import { Badge } from "../ui/badge.tsx";
import { Button } from "../ui/button.tsx";
import { SegmentedControl } from "../ui/segmented-control.tsx";
import { TextArea } from "../ui/text-area.tsx";
import { toast } from "../ui/toaster.tsx";

const TONE = {
  live: "success",
  connecting: "info",
  reconnecting: "warning",
  offline: "danger",
  ended: "neutral",
} as const;

const LINE_STATE: Partial<Record<NonNullable<SessionLine["status"]>, string>> = {
  running: "running",
  ok: "pass",
  error: "fail",
  denied: "fail",
  cancelled: "neutral",
};

/**
 * Follows the run's live session while an attempt runs. The stream is opened only then, reopened
 * when the attempts running change (a branch starts or ends; lines already seen are kept and not
 * repeated), and closed as soon as the run detail shows none running (a reconnect would find
 * nothing).
 */
export function useLiveSession(runId: string, lease: string | undefined) {
  const { client } = useFactory();
  const [log, setLog] = useState<SessionLog>(emptySessionLog);
  const [stream, setStream] = useState<SessionState>("connecting");
  useEffect(() => {
    if (!lease) return;
    setStream("connecting");
    return client.watchSession(runId, {
      onEvent: (e) => setLog((l) => addSessionEvent(l, e)),
      onState: setStream,
    });
  }, [client, runId, lease]);
  return { log, stream };
}

export function LiveSession({ run }: { run: RunDetail }) {
  const attempts = runningAttempts(run);
  const { log, stream } = useLiveSession(run.id, runningKey(attempts));
  const state = sessionState(attempts.length > 0, stream);
  return <LiveSessionPanel run={run} log={log} state={state} />;
}

export function LiveSessionPanel({
  run,
  log,
  state,
}: {
  run: RunDetail;
  log: SessionLog;
  state: SessionState;
}) {
  const caps = useCaps(run.requesterId);
  const hosted = useHosted();
  const guidance = liveGuidance(run, caps);
  return (
    <Section
      title="Live session"
      aside={
        <Badge tone={TONE[state]} dot live={state === "live"} data-session-state={state}>
          {SESSION_STATE_TEXT[state]}
        </Badge>
      }
    >
      <SessionView lines={log.lines} missed={log.missed} ended={state === "ended"} />
      {state !== "ended" &&
        (guidance.enabled && !hosted ? (
          <GuidanceForm runId={run.id} stages={guidance.stages} />
        ) : (
          <p className="sf-muted" data-no-guidance>
            {guidance.enabled
              ? "This hosted attempt is already running. Request changes during review to guide the next revision."
              : guidance.reason}
          </p>
        ))}
    </Section>
  );
}

/** The session's lines, newest last. */
export function SessionView({
  lines,
  missed,
  ended,
}: {
  lines: readonly SessionLine[];
  missed: number;
  ended: boolean;
}) {
  return (
    <div className="sf-session" data-session>
      {lines.length === 0 ? (
        <p className="sf-muted">
          {ended
            ? "No agent attempt is running, so there is nothing to join. The Trace tab has each attempt's transcript."
            : "Waiting for the agent's first events…"}
        </p>
      ) : (
        <ol className="sf-session__lines" aria-live="polite" aria-relevant="additions">
          {lines.map((l) => (
            <li key={l.key} className="sf-session__line" data-kind={l.kind}>
              <time className="sf-mono sf-muted" dateTime={new Date(l.at).toISOString()}>
                {clock(l.at)}
              </time>{" "}
              {l.branch !== undefined && (
                <span className="sf-muted" data-branch={l.branch}>
                  branch {l.branch} ·{" "}
                </span>
              )}
              {l.kind === "tool" ? (
                <>
                  <code>{l.text}</code>{" "}
                  {l.status && (
                    <span className="sf-s" data-s={LINE_STATE[l.status] ?? "neutral"}>
                      {l.status}
                    </span>
                  )}
                </>
              ) : (
                <span className={l.kind === "reasoning" || l.kind === "gap" ? "sf-muted" : ""}>
                  {l.text}
                </span>
              )}
            </li>
          ))}
        </ol>
      )}
      {missed > 0 && (
        <p className="sf-muted" data-session-missed={missed}>
          {missed} live {missed === 1 ? "event" : "events"} didn't arrive here; the transcript keeps
          them all.
        </p>
      )}
      {ended && lines.length > 0 && (
        <p className="sf-muted" data-session-ended>
          The attempt ended, and its session with it. Its transcript is on the Trace tab.
        </p>
      )}
    </div>
  );
}

/**
 * Guidance into the running attempt: a new turn on its own session (ADR-0020 §5). For a fanout,
 * into every running branch's session alike.
 */
export function GuidanceForm({ runId, stages }: { runId: string; stages: readonly StageRun[] }) {
  const { client } = useFactory();
  const [text, setText] = useState("");
  const [mode, setMode] = useState<LiveMode>("next_turn");
  const [busy, setBusy] = useState(false);
  const problem = guidanceProblem(text);
  const target = guidanceTarget(stages);
  const options = useMemo(
    () =>
      (["next_turn", "interrupt"] as const).map((m) => ({
        value: m,
        label: LIVE_MODE_TEXT[m].label,
      })),
    [],
  );
  const send = async () => {
    if (problem || busy) return;
    setBusy(true);
    const action: RunAction = { kind: "guide", text: text.trim(), live: mode };
    const r = await client.act(runId, action);
    setBusy(false);
    if (r.ok) {
      toast.success("Guidance sent", {
        description: "It reaches the agent with its worker's next heartbeat, within about 20 s.",
      });
      setText("");
    } else toast.error("Not sent", { description: r.error });
  };
  return (
    <div className="sf-guidance" data-guidance-form>
      <TextArea
        label={target.label}
        hint={
          <>
            {target.hint && <>{target.hint} </>}
            {LIVE_MODE_TEXT[mode].hint} The agent sees who sent it. The gates and the approval still
            check everything it pushes.
          </>
        }
        value={text}
        maxLength={GUIDANCE_MAX}
        counter
        minRows={2}
        onChange={(e: ChangeEvent<HTMLTextAreaElement>) => setText(e.target.value)}
        onSubmitShortcut={() => void send()}
      />
      <div className="sf-row-actions">
        <SegmentedControl<LiveMode>
          size="sm"
          aria-label="When the agent takes it"
          value={mode}
          onChange={setMode}
          options={options}
        />
        <Button
          variant={mode === "interrupt" ? "destructive" : "primary"}
          disabled={busy || problem !== undefined}
          title={problem}
          onClick={() => void send()}
          data-send-guidance={mode}
        >
          {mode === "interrupt" ? "Interrupt and send" : "Send guidance"}
        </Button>
      </div>
    </div>
  );
}
