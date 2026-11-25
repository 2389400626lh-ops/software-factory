/**
 * Spend against the run's limits (`RunDetailResponse.limits`): cost, wall-clock time and gate
 * retries, each in words and as a meter, with a state that says so in text, not only color.
 */
import type { LimitRow, LimitState } from "../../model/limits.ts";

const S: Record<LimitState, string> = { ok: "pass", near: "waiting", over: "fail" };
const WORD: Record<LimitState, string> = { ok: "within", near: "close to the limit", over: "over" };

export function LimitsView({ rows }: { rows: readonly LimitRow[] }) {
  if (rows.length === 0)
    return (
      <p className="sf-muted">This run has no limits recorded (a server from before Wave 8).</p>
    );
  return (
    <dl className="sf-kv sf-kv--spend" data-limits>
      {rows.map((r) => (
        <div key={r.id} className="sf-limit" data-limit={r.id} data-limit-state={r.state}>
          <dt>{r.label}</dt>
          <dd>
            <meter
              className="sf-limit__meter"
              min={0}
              max={1}
              low={0.8}
              high={0.99}
              optimum={0}
              value={Math.min(r.ratio, 1)}
              aria-label={`${r.label}: ${r.text}`}
            />{" "}
            <span className="sf-mono">{r.text}</span>{" "}
            <span className="sf-s" data-s={S[r.state]}>
              {WORD[r.state]}
            </span>
          </dd>
        </div>
      ))}
    </dl>
  );
}
