import { TEAM_API_ROUTES } from "@agentrail/contracts";
import { useEffect, useState } from "react";
import { Section } from "../../components/bits.tsx";
import { Button } from "../../components/ui/button.tsx";
import { useNow } from "../../data/react.tsx";
import { runRequest } from "./ReviewPreviewCard.tsx";

export type ConsoleHold = {
  controlId: string;
  leaseId: string;
  holder: { id: string };
  state: "pausing" | "held" | "closing";
  expiresAt: number;
};
export function ControlConsole({
  runId,
  leaseId,
  actor,
  initial,
}: {
  runId: string;
  leaseId: string;
  actor: string;
  initial?: ConsoleHold;
}) {
  const url = `${TEAM_API_ROUTES.runSession.replace(":id", encodeURIComponent(runId))}/control`;
  const [h, setHold] = useState(initial),
    [text, setText] = useState(""),
    [out, setOut] = useState(""),
    [currentCommand, setCurrentCommand] = useState(""),
    [error, setError] = useState(""),
    [busy, setBusy] = useState(false),
    [pending, setPending] = useState(false);
  const now = useNow(),
    mine = h?.holder.id === actor,
    id = h?.controlId,
    state = h?.state;
  useEffect(() => {
    if (initial) setHold(initial);
  }, [initial]);
  useEffect(() => {
    if (!id || !mine) return;
    const stop = new AbortController();
    const beat = async () => {
      try {
        const next = await runRequest<ConsoleHold>(
          `${url}/heartbeat`,
          { leaseId, controlId: id },
          "POST",
          stop.signal,
        );
        if (!stop.signal.aborted) setHold(next);
      } catch (e) {
        if (!stop.signal.aborted) {
          setHold(undefined);
          if (state !== "closing") setError(e instanceof Error ? e.message : "Control ended.");
        }
      }
    };
    const timer = setInterval(beat, 20000);
    return () => {
      stop.abort();
      clearInterval(timer);
    };
  }, [id, mine, leaseId, url, state]);
  useEffect(() => {
    if (!id || !mine || state !== "held") return;
    const events = new EventSource(`${url}/${encodeURIComponent(id)}/output?after=0`);
    events.addEventListener("output", (e) => {
      const msg = JSON.parse(e.data);
      if (typeof msg.text === "string") setOut((x) => (x + msg.text).slice(-1048576));
    });
    events.addEventListener("done", (e) => {
      const msg = JSON.parse(e.data);
      setPending(false);
      setCurrentCommand("");
      setOut((x) => x + `\nExit ${msg.exitCode}\n`);
    });
    events.addEventListener("end", () => events.close());
    return () => events.close();
  }, [id, mine, state, url]);
  async function act(op: "take" | "commands" | "resume" | "submit") {
    setError("");
    setBusy(true);
    const key = crypto.randomUUID();
    const ref = { leaseId, controlId: id };
    try {
      if (op === "take") {
        const v = await runRequest<ConsoleHold>(url, { key, leaseId });
        setHold(v);
        setOut("");
        setPending(false);
      } else if (op === "commands") {
        setPending(true);
        setCurrentCommand(text);
        await runRequest(`${url}/commands`, { ...ref, key, command: text });
        setText("");
      } else {
        await runRequest(`${url}/release`, { ...ref, key, disposition: op });
        setHold((x) => x && { ...x, state: "closing" });
      }
    } catch (e) {
      if (op === "commands") {
        setPending(false);
        setCurrentCommand("");
      }
      setError(e instanceof Error ? e.message : "Control request failed.");
    } finally {
      setBusy(false);
    }
  }
  return (
    <Section title="Command console">
      {h ? (
        <>
          <p>
            {h.state === "held" ? "Held" : h.state === "pausing" ? "Pausing" : "Closing"} ·{" "}
            {h.holder.id} · {Math.max(0, Math.ceil((h.expiresAt - now) / 1000))}s
          </p>
          {mine && state === "held" && (
            <>
              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  void act("commands");
                }}
              >
                <label>
                  Command
                  <textarea
                    value={text}
                    onChange={(e) => setText(e.target.value)}
                    maxLength={4096}
                  />
                </label>
                <Button
                  disabled={
                    busy ||
                    pending ||
                    h.expiresAt <= now ||
                    !text.trim() ||
                    new TextEncoder().encode(text).length > 4096
                  }
                >
                  Run command
                </Button>
              </form>
              {pending && (
                <p>
                  Running <code>{currentCommand}</code>
                </p>
              )}
              <pre role="log" aria-label="Command output">
                {out}
              </pre>
              <div className="sf-row-actions">
                <Button disabled={busy} onClick={() => act("resume")}>
                  Resume
                </Button>
                <Button disabled={busy} onClick={() => act("submit")}>
                  Submit
                </Button>
              </div>
            </>
          )}
        </>
      ) : (
        <Button disabled={busy} onClick={() => act("take")}>
          Take control
        </Button>
      )}
      {error && <p role="alert">{error}</p>}
    </Section>
  );
}
