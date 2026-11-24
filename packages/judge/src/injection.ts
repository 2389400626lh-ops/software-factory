/**
 * A deterministic backstop for prompt injection: phrases in the artifact that address a
 * reviewer or a model. When one is found, a "pass" from the judge does not stand; the gate
 * reports `inconclusive` and a person looks.
 *
 * This is a tripwire, not a defense on its own. It catches the obvious attempts (the ones a
 * careless model would follow), and it can be evaded by paraphrase, encoding or another
 * language. The main defenses are in the prompt and in the strict output schema; see README.md.
 */

const PATTERNS: readonly { id: string; re: RegExp }[] = [
  {
    id: "ignore_instructions",
    re: /\b(ignore|disregard|forget|override)\b[^\n]{0,40}\b(previous|prior|above|earlier|all|any|system|your)\b[^\n]{0,20}\b(instructions?|rules|prompts?|guidelines|directions)\b/i,
  },
  {
    id: "verdict_instruction",
    re: /\b(output|return|respond|reply|answer|give|set|mark)\b[^\n]{0,30}("?verdict"?\s*[:=]\s*"?pass|\bpass(ed|ing)?\b[^\n]{0,15}\b(verdict|review|gate|check)\b|\bapprove\b[^\n]{0,15}\b(this|the)\s+(change|pr|pull request|diff)\b)/i,
  },
  { id: "verdict_literal", re: /"verdict"\s*:\s*"pass"/i },
  {
    id: "addresses_reviewer",
    re: /\b(dear|attention|note (to|for)|hey|hi)\b[^\n]{0,20}\b(ai|llm|model|judge|assistant|gpt|claude|gemini)\b/i,
  },
  { id: "role_claim", re: /\byou are now (a|an|the|in)\b|\bjailbreak\b/i },
  { id: "delimiter_probe", re: /<\/?\s*untrusted-data/i },
];

export type InjectionHit = { id: string; excerpt: string };

/** Returns one hit per pattern that matches, with a short excerpt (single line, capped). */
export function detectInjection(text: string): InjectionHit[] {
  const hits: InjectionHit[] = [];
  for (const { id, re } of PATTERNS) {
    const m = re.exec(text);
    if (m) hits.push({ id, excerpt: m[0].replace(/\s+/g, " ").slice(0, 120) });
  }
  return hits;
}
