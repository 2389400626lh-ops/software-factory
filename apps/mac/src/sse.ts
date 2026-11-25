/**
 * An incremental server-sent events parser (the WHATWG "event stream" rules), for reading
 * `GET /api/v0/events` with fetch. Runtime-neutral: no EventSource, which Bun and Node lack and
 * which can't set Last-Event-ID on its first connection anyway.
 */

export interface SseMessage {
  /** The `id:` field, if the message had one. */
  id?: string;
  /** The `event:` field; "message" when absent. */
  event: string;
  data: string;
}

/** Feed it text chunks as they arrive; it returns the messages each chunk completes. */
export function sseParser() {
  let buffer = "";
  let data: string[] = [];
  let event = "";
  let id: string | undefined;
  let sawField = false;

  const line = (text: string, out: SseMessage[]) => {
    if (text === "") {
      if (sawField && data.length > 0) {
        const message: SseMessage = { event: event || "message", data: data.join("\n") };
        if (id !== undefined) message.id = id;
        out.push(message);
      }
      data = [];
      event = "";
      id = undefined;
      sawField = false;
      return;
    }
    if (text.startsWith(":")) return; // comment, such as the server's keepalive
    const colon = text.indexOf(":");
    const field = colon === -1 ? text : text.slice(0, colon);
    let value = colon === -1 ? "" : text.slice(colon + 1);
    if (value.startsWith(" ")) value = value.slice(1);
    sawField = true;
    if (field === "data") data.push(value);
    else if (field === "event") event = value;
    else if (field === "id" && !value.includes("\0")) id = value;
    // retry: and unknown fields are ignored; the watcher has its own backoff.
  };

  return {
    feed(chunk: string): SseMessage[] {
      buffer += chunk;
      const out: SseMessage[] = [];
      // Lines end in \n, \r\n or \r. A trailing \r may be half of \r\n, so wait for more.
      while (true) {
        const match = /\r\n|\r|\n/.exec(buffer);
        if (!match) break;
        if (match[0] === "\r" && match.index === buffer.length - 1) break;
        line(buffer.slice(0, match.index), out);
        buffer = buffer.slice(match.index + match[0].length);
      }
      return out;
    },
  };
}
