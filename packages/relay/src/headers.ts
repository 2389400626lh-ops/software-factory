export function providerHeaders(h: Headers) {
  const skip = new Set([
    "connection",
    "keep-alive",
    "proxy-authenticate",
    "proxy-authorization",
    "proxy-connection",
    "te",
    "trailer",
    "transfer-encoding",
    "upgrade",
    ...(h.get("connection") ?? "")
      .toLowerCase()
      .split(",")
      .map((x) => x.trim()),
  ]);
  return Object.fromEntries(
    Array.from(h)
      .filter(([key]) => !skip.has(key.toLowerCase()))
      .map(([key, value]) => [key.toLowerCase(), value]),
  );
}
