import { type EventEnvelope, validate } from "@agentrail/contracts";

/** Decode complete SSE records, including CRLF split across reads and multi-line data. */
export async function* envelopes(
  body: ReadableStream<Uint8Array>,
  signal?: AbortSignal,
): AsyncGenerator<EventEnvelope> {
  const reader = body.getReader();
  const cancel = () => {
    void reader.cancel().catch(() => {});
  };
  signal?.addEventListener("abort", cancel, { once: true });
  let pending = "",
    skipLF = false,
    id = "",
    event = "",
    data: string[] = [];
  const decoder = new TextDecoder();
  try {
    while (!signal?.aborted) {
      const chunk = await reader.read();
      if (chunk.done) break;
      pending += decoder.decode(chunk.value, { stream: true });
      while (pending.length && !signal?.aborted) {
        if (skipLF && pending.startsWith("\n")) pending = pending.slice(1);
        skipLF = false;
        const end = pending.search(/[\r\n]/);
        if (end < 0) break;
        const line = pending.slice(0, end);
        skipLF = pending[end] === "\r";
        pending = pending.slice(end + 1);
        if (!line) {
          if (event === "end") return;
          if (data.length) {
            const parsed = validate("EventEnvelope", JSON.parse(data.join("\n")));
            if (!parsed.ok || (id && id !== parsed.value.id))
              throw new Error("Invalid event envelope or SSE id");
            yield parsed.value;
          }
          data = [];
          id = "";
          event = "";
        } else {
          const colon = line.indexOf(":");
          const field = colon < 0 ? line : line.slice(0, colon);
          const value = colon < 0 ? "" : line.slice(colon + 1).replace(/^ /, "");
          if (field === "data") data.push(value);
          if (field === "id" && !value.includes("\0")) id = value;
          if (field === "event") event = value;
        }
      }
    }
  } finally {
    signal?.removeEventListener("abort", cancel);
    try {
      await reader.cancel();
    } finally {
      reader.releaseLock();
    }
  }
}
