/** Small text helpers shared by the engine and the feedback builder. */

/** Collapses whitespace into single spaces and trims, so the text fits on one line. */
export function oneLine(text: string, maxChars = 300): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length <= maxChars ? flat : `${flat.slice(0, maxChars - 1).trimEnd()}…`;
}

/**
 * Cuts long text to about `maxChars`, keeping the start and (mostly) the end, where a log
 * usually says what went wrong. Cuts on line breaks when it can and says how much it left out.
 */
export function capText(text: string, maxChars: number): { text: string; truncated: boolean } {
  if (text.length <= maxChars) return { text, truncated: false };
  const budget = Math.max(0, maxChars);
  const headSize = Math.floor(budget * 0.25);
  const tailSize = budget - headSize;
  let head = text.slice(0, headSize);
  let tail = tailSize > 0 ? text.slice(text.length - tailSize) : "";
  // Prefer whole lines, as long as that doesn't throw away most of the budget.
  const headBreak = head.lastIndexOf("\n");
  if (headBreak > headSize / 2) head = head.slice(0, headBreak);
  const tailBreak = tail.indexOf("\n");
  if (tailBreak !== -1 && tailBreak < tailSize / 2) tail = tail.slice(tailBreak + 1);
  const omitted = text.length - head.length - tail.length;
  const marker = `… [${omitted} characters omitted] …`;
  return { text: [head, marker, tail].filter((part) => part !== "").join("\n"), truncated: true };
}

/** A rough rate for turning a token budget into characters. Good enough for a cap. */
export const CHARS_PER_TOKEN = 4;

/** A rough token count for a text. */
export function estimateTokens(text: string): number {
  return Math.ceil(text.length / CHARS_PER_TOKEN);
}

export function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message || error.name;
  return typeof error === "string" ? error : String(error);
}

export const plural = (count: number, one: string, many = `${one}s`) =>
  `${count} ${count === 1 ? one : many}`;
