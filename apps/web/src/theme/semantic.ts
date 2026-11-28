/**
 * The TypeScript side of src/styles/tokens.css: which affectUI Badge tone and glyph each semantic
 * state uses. Colors stay in the CSS file; this only names them.
 */
import type { BadgeTone } from "../components/ui/badge.tsx";
import type { SemanticState } from "../model/types.ts";

export const TONE: Record<SemanticState, BadgeTone> = {
  pass: "success",
  fail: "danger",
  waiting: "warning",
  blocked: "danger",
  stale: "purple",
  running: "info",
  neutral: "neutral",
};

/** A glyph per state, so color is never the only signal */
export const GLYPH: Record<SemanticState, string> = {
  pass: "✓",
  fail: "✕",
  waiting: "●",
  blocked: "⊘",
  stale: "↻",
  running: "◌",
  neutral: "–",
};
