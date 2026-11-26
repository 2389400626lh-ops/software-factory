export function renderDedupeKey(
  template: string,
  evaluate: (expression: string) => unknown,
): string {
  const out = template.replace(/\{\{([\s\S]*?)\}\}/g, (_, expression: string) => {
    const value = evaluate(expression.trim());
    if (typeof value !== "string" && typeof value !== "number" && typeof value !== "boolean")
      throw Error(`dedupe_key: ${JSON.stringify(expression)} is not a string`);
    return String(value);
  });
  if (!out) throw Error("dedupe_key rendered empty");
  return out;
}
