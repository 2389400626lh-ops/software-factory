// Synthetic credentials for the exit suite. The spellings follow agent-stage/src/secrets.ts.
export const canary = (name: string) => `test-token-${name}-"\\\té雪/end`;

/** Independent byte oracle; JSON.stringify supplies the JSON grammar, including control escapes. */
function jsonSpellings(value: string): string[] {
  const json = JSON.stringify(value).slice(1, -1);
  const ascii = (upper: boolean) =>
    json.replace(/[^ -~]/g, (unit) => {
      const digits = unit.charCodeAt(0).toString(16).padStart(4, "0");
      return `\\u${upper ? digits.toUpperCase() : digits}`;
    });
  return [json, ascii(false), ascii(true)];
}

export function guardSpellings(value: string): string[] {
  return [...new Set([value, ...jsonSpellings(value)])];
}

/** Also recognize serializers that escape a forward slash. */
export function spellings(value: string): string[] {
  const json = jsonSpellings(value);
  return [...new Set([value, ...json, ...json.map((form) => form.replaceAll("/", "\\/"))])];
}

export function webhookKeySpellings(key: Buffer): [string, string][] {
  const base64 = key.toString("base64");
  const hex = key.toString("hex");
  return [
    ["signing key", key.toString()],
    ["base64 signing key", base64],
    ["Standard Webhooks signing key", `whsec_${base64}`],
    ["hex signing key", hex],
    ["uppercase hex signing key", hex.toUpperCase()],
  ];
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
