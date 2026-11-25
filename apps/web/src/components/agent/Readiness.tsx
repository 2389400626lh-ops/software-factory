/**
 * The readiness headline: the one line a reviewer reads first, at the top of the evidence card.
 * The server derives it from gates, approvals and artifact versions; an agent never sets it.
 */
import type { Readiness } from "../../model/types.ts";

const STATE: Record<Readiness["state"], { s: string; glyph: string; word: string }> = {
  ready: { s: "pass", glyph: "✓", word: "Ready" },
  not_ready: { s: "fail", glyph: "✕", word: "Not ready" },
  pending: { s: "running", glyph: "◌", word: "Checking" },
};

export function ReadinessHeadline({ readiness }: { readiness: Readiness }) {
  const state = STATE[readiness.state];
  return (
    <p className="sf-ready sf-s" data-readiness={readiness.state} data-s={state.s}>
      <span className="sf-ready__glyph" aria-hidden="true">
        {state.glyph}
      </span>
      <span className="sf-sr">{state.word}: </span>
      <strong>{readiness.headline}</strong>
    </p>
  );
}
