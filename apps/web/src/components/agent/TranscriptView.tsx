/**
 * An agent's transcript by turn: what it said, each tool call with its result, permission
 * decisions, questions and errors, with the turn's tokens and cost.
 */
import type { Transcript, TranscriptStep, TranscriptTurn } from "../../model/transcript.ts";

const TOOL_S: Record<Extract<TranscriptStep, { kind: "tool" }>["status"], string> = {
  ok: "pass",
  error: "fail",
  denied: "blocked",
  cancelled: "neutral",
  running: "running",
};

function Step({ step }: { step: TranscriptStep }) {
  switch (step.kind) {
    case "message":
      return (
        <li className="sf-tx__step" data-step="message" data-channel={step.channel}>
          {step.channel === "reasoning" && <span className="sf-muted">thinking · </span>}
          {step.text}
        </li>
      );
    case "tool":
      return (
        <li className="sf-tx__step" data-step="tool" data-status={step.status}>
          <span className="sf-s" data-s={TOOL_S[step.status]}>
            {step.status}
          </span>{" "}
          <code>{step.name}</code> <span className="sf-mono">{step.input}</span>
          {step.output && (
            <pre className="sf-tx__out">
              {step.output}
              {step.truncated ? "\n… (truncated)" : ""}
            </pre>
          )}
        </li>
      );
    case "permission":
      return (
        <li className="sf-tx__step" data-step="permission" data-decision={step.decision}>
          <span className="sf-s" data-s={step.decision === "allow" ? "pass" : "blocked"}>
            {step.decision === "allow" ? "allowed" : "denied"}
          </span>{" "}
          <code>{step.tool}</code> <span className="sf-mono">{step.input}</span>
          <span className="sf-muted"> · {step.reason}</span>
        </li>
      );
    case "question":
      return (
        <li className="sf-tx__step" data-step="question">
          <span className="sf-s" data-s="waiting">
            asked
          </span>{" "}
          “{step.text}”
        </li>
      );
    case "error":
      return (
        <li className="sf-tx__step" data-step="error">
          <span className="sf-s" data-s="fail">
            {step.code}
          </span>{" "}
          {step.message}
        </li>
      );
    default:
      return (
        <li className="sf-tx__step sf-muted" data-step="note">
          {step.text}
        </li>
      );
  }
}

const tokens = (n: number | undefined) =>
  n === undefined ? "–" : n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n);

function Turn({ turn }: { turn: TranscriptTurn }) {
  const s = turn.status === "completed" ? "pass" : turn.status === "running" ? "running" : "fail";
  return (
    <section className="sf-tx__turn" data-turn={turn.turn} aria-label={`Turn ${turn.turn}`}>
      <header className="sf-tx__head">
        <h4 className="sf-h">
          Turn {turn.turn}
          {turn.resumed ? " · resumed" : ""}
        </h4>
        <span className="sf-s" data-s={s}>
          {turn.status}
        </span>
        <span className="sf-mono sf-muted">
          {tokens(turn.inputTokens)} in · {tokens(turn.outputTokens)} out ·{" "}
          {turn.costUsd === undefined || turn.costUsd === null
            ? "cost not reported"
            : `$${turn.costUsd.toFixed(2)}`}
        </span>
      </header>
      <ol className="sf-tx__steps">
        {turn.steps.map((step, i) => (
          // biome-ignore lint/suspicious/noArrayIndexKey: steps are positional
          <Step key={i} step={step} />
        ))}
      </ol>
      {turn.filesChanged.length > 0 && (
        <p className="sf-muted">
          Files changed:{" "}
          {turn.filesChanged.map((f) => (
            <code key={f}>{f} </code>
          ))}
        </p>
      )}
      {turn.result && <p className="sf-tx__result">{turn.result}</p>}
    </section>
  );
}

export function TranscriptView({ transcript }: { transcript: Transcript }) {
  if (transcript.turns.length === 0)
    return <p className="sf-muted">This transcript holds no harness events.</p>;
  return (
    <div className="sf-tx">
      <p className="sf-muted">
        {transcript.turns.length} {transcript.turns.length === 1 ? "turn" : "turns"} ·{" "}
        {tokens(transcript.inputTokens)} tokens in · {tokens(transcript.outputTokens)} out · $
        {transcript.costUsd.toFixed(2)}
        {transcript.skipped > 0 ? ` · ${transcript.skipped} unreadable lines skipped` : ""}
      </p>
      {transcript.turns.map((t) => (
        <Turn key={t.turn} turn={t} />
      ))}
    </div>
  );
}
