// Synthetic credentials for the exit suite. The spellings follow agent-stage/src/secrets.ts.
export const canary = (name: string) => `test-token-${name}-"\\\té雪-end`;

/** Independent byte oracle; JSON.stringify supplies the JSON grammar, including control escapes. */
export function spellings(value: string): string[] {
  const json = JSON.stringify(value).slice(1, -1);
  const ascii = (upper: boolean) =>
    json.replace(/[^ -~]/g, (unit) => {
      const digits = unit.charCodeAt(0).toString(16).padStart(4, "0");
      return `\\u${upper ? digits.toUpperCase() : digits}`;
    });
  return [...new Set([value, json, ascii(false), ascii(true)])];
}

/** Scan bytes (also suitable for a SQLite file) and return labels only. */
export function matches(
  bytes: string | Uint8Array,
  secrets: ReadonlyMap<string, string>,
): string[] {
  const buffer = Buffer.from(bytes);
  return [...secrets]
    .filter(([, value]) => spellings(value).some((form) => buffer.includes(form)))
    .map(([name]) => name);
}
