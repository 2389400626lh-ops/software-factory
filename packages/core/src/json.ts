// Reject lossy serialization (e.g. NaN, undefined) before live reducers see it.
function equalJson(original: unknown, parsed: unknown): boolean {
  if (original === parsed) return true;
  if (!original || !parsed || typeof original !== "object" || typeof parsed !== "object")
    return false;
  const keys = Object.keys(original);
  return (
    Object.getPrototypeOf(original) === Object.getPrototypeOf(parsed) &&
    !Object.getOwnPropertySymbols(original).some((key) =>
      Object.prototype.propertyIsEnumerable.call(original, key),
    ) &&
    keys.length === Object.keys(parsed).length &&
    keys.every(
      (key) =>
        Object.hasOwn(parsed, key) &&
        equalJson(Reflect.get(original, key), Reflect.get(parsed, key)),
    )
  );
}
export function encode(value: unknown) {
  const text = JSON.stringify(value);
  if (text === undefined || !equalJson(value, JSON.parse(text)))
    throw new TypeError("Expected lossless JSON");
  return text;
}
