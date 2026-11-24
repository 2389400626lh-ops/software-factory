"use client";

/*
 * affectUI Pro – licensed under https://www.affectui.com/license, not under this project's open-source license. Don't copy it out of this project.
 */
import { useEffect, useId, useLayoutEffect, useRef, useState, type KeyboardEvent, type ReactNode } from "react";

/*
 * Run Controls – every control a running agent needs, in one composer, in a single self-contained file.
 *   · the answer streams in with a soft caret; Stop (or Esc) cuts it where it is, Resume carries on from exactly there,
 *     Retry starts the answer over, Dismiss drops it
 *   · type while the agent works: Enter steers it right away – the note drops into the answer where it lands – and
 *     ⌥ Enter queues it for when the run is done
 *   · Chat or Act, what the agent may do without asking, and how full the context is, all in the composer's last row
 * Classic style: a gray tray holds the run as a white panel, the queue sits right on the tray and the composer is a
 * white field below it.
 * The component draws; the run itself is yours – feed it the answer and the status, and react to the callbacks.
 * Icons: Hugeicons Free (MIT, © Hugeicons, hugeicons.com).
 */

export type RunStatus = "idle" | "running" | "stopped" | "error" | "done";
export type RunMode = "chat" | "act";
export type RunPermission = "ask" | "edits" | "full";
/** A note sent while the agent worked – `at` is where in the answer it landed (characters) */
export type RunSteer = { at: number; text: string };
export type RunQueued = { id: string; text: string };

export type RunControlsProps = {
  /** The agent – its id gives it its own pixel mark */
  agent?: { id: string; name: string };
  /** What you asked */
  prompt?: string;
  /** The answer so far */
  answer?: string;
  status?: RunStatus;
  steers?: RunSteer[];
  /** Messages waiting for the run to finish */
  queue?: RunQueued[];
  /** Chat answers, Act works in your files and tools */
  mode?: RunMode;
  defaultMode?: RunMode;
  onModeChange?: (mode: RunMode) => void;
  /** What the agent may do without asking (Act only) */
  permission?: RunPermission;
  defaultPermission?: RunPermission;
  onPermissionChange?: (permission: RunPermission) => void;
  /** Share of the context window in use, 0–1 */
  context?: number;
  /** Seconds the run took – shown when it's done */
  took?: number;
  onSend?: (text: string) => void;
  onSteer?: (text: string) => void;
  onQueue?: (text: string) => void;
  onUnqueue?: (id: string) => void;
  onStop?: () => void;
  onResume?: () => void;
  onRetry?: () => void;
  onDismiss?: () => void;
  placeholder?: string;
  className?: string;
};

/* ---------- Icons: Hugeicons Free, 24 × 24 strokes drawn at 16px ---------- */
const svg = (children: ReactNode, size = 16) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    {children}
  </svg>
);
const IconUp = () => svg(<><path d="M12 5.5V19" /><path d="M18 11C18 11 13.5811 5.00001 12 5C10.4188 4.99999 6 11 6 11" /></>);
const IconStop = () => (
  <svg width="16" height="16" viewBox="0 0 24 24" aria-hidden="true">
    <rect x="6" y="6" width="12" height="12" rx="3" fill="currentColor" />
  </svg>
);
const IconPlay = () => svg(<path d="M18.8906 12.846C18.5371 14.189 16.8667 15.138 13.5257 17.0361C10.296 18.8709 8.6812 19.7884 7.37983 19.4196C6.8418 19.2671 6.35159 18.9776 5.95624 18.5787C5 17.6139 5 15.7426 5 12C5 8.2574 5 6.3861 5.95624 5.42132C6.35159 5.02245 6.8418 4.73288 7.37983 4.58042C8.6812 4.21165 10.296 5.12907 13.5257 6.96393C16.8667 8.86197 18.5371 9.811 18.8906 11.154C19.0365 11.7084 19.0365 12.2916 18.8906 12.846Z" />, 14);
const IconRetry = () => svg(<path d="M20.0092 2V5.13219C20.0092 5.42605 19.6418 5.55908 19.4537 5.33333C17.6226 3.2875 14.9617 2 12 2C6.47715 2 2 6.47715 2 12C2 17.5228 6.47715 22 12 22C17.5228 22 22 17.5228 22 12" />, 14);
const IconClose = () => svg(<path d="M18 6L6.00081 17.9992M17.9992 18L6 6.00085" />, 14);
const IconSteer = () => svg(<><path d="M4 3V5.07692C4 7.07786 4 8.07833 4.14533 8.91545C4.94529 13.5235 8.90656 17.1376 13.9574 17.8674C14.8749 18 16.8068 18 19 18" /><path d="M17 21C17.6068 20.4102 20 18.8403 20 18C20 17.1597 17.6068 15.5898 17 15" /></>, 14);
const IconQueue = () => svg(<><path d="M18 18H6C5.05719 18 4.58579 18 4.29289 17.7071C4 17.4142 4 16.9428 4 16C4 15.0572 4 14.5858 4.29289 14.2929C4.58579 14 5.05719 14 6 14H18C18.9428 14 19.4142 14 19.7071 14.2929C20 14.5858 20 15.0572 20 16C20 16.9428 20 17.4142 19.7071 17.7071C19.4142 18 18.9428 18 18 18Z" /><path d="M4 10H20" /><path d="M4 6H20" /></>, 14);
const IconChevron = () => svg(<path d="M18 9.00005C18 9.00005 13.5811 15 12 15C10.4188 15 6 9 6 9" />, 12);
const IconCheck = () => svg(<path d="M5 14L8.5 17.5L19 6.5" />, 14);
const IconShield = () => svg(<path d="M18.7088 3.49534C16.8165 2.55382 14.5009 2 12 2C9.4991 2 7.1835 2.55382 5.29116 3.49534C4.36318 3.95706 3.89919 4.18792 3.4496 4.91378C3 5.63965 3 6.34248 3 7.74814V11.2371C3 16.9205 7.54236 20.0804 10.173 21.4338C10.9067 21.8113 11.2735 22 12 22C12.7265 22 13.0933 21.8113 13.8269 21.4338C16.4576 20.0804 21 16.9205 21 11.2371L21 7.74814C21 6.34249 21 5.63966 20.5504 4.91378C20.1008 4.18791 19.6368 3.95706 18.7088 3.49534Z" />);
const IconEdit = () => svg(<><path d="M16.4249 4.60509L17.4149 3.6151C18.2351 2.79497 19.5648 2.79497 20.3849 3.6151C21.205 4.43524 21.205 5.76493 20.3849 6.58507L19.3949 7.57506M16.4249 4.60509L9.76558 11.2644C9.25807 11.772 8.89804 12.4078 8.72397 13.1041L8 16L10.8959 15.276C11.5922 15.102 12.228 14.7419 12.7356 14.2344L19.3949 7.57506M16.4249 4.60509L19.3949 7.57506" /><path d="M18.9999 13.5C18.9999 16.7875 18.9999 18.4312 18.092 19.5376C17.9258 19.7401 17.7401 19.9258 17.5375 20.092C16.4312 21 14.7874 21 11.4999 21H11C7.22876 21 5.34316 21 4.17159 19.8284C3.00003 18.6569 3 16.7712 3 13V12.5C3 9.21252 3 7.56879 3.90794 6.46244C4.07417 6.2599 4.2599 6.07417 4.46244 5.90794C5.56879 5 7.21252 5 10.5 5" /></>);
const IconFlash = () => svg(<path d="M5.22576 11.3294L12.224 2.34651C12.7713 1.64397 13.7972 2.08124 13.7972 3.01707V9.96994C13.7972 10.5305 14.1995 10.985 14.6958 10.985H18.0996C18.8729 10.985 19.2851 12.0149 18.7742 12.6706L11.776 21.6535C11.2287 22.356 10.2028 21.9188 10.2028 20.9829V14.0301C10.2028 13.4695 9.80048 13.015 9.3042 13.015H5.90035C5.12711 13.015 4.71494 11.9851 5.22576 11.3294Z" />);

const PERMISSIONS: { id: RunPermission; label: string; hint: string; icon: () => ReactNode }[] = [
  { id: "ask", label: "Ask first", hint: "Asks before every change", icon: IconShield },
  { id: "edits", label: "Auto-edit", hint: "Edits files, asks for the rest", icon: IconEdit },
  { id: "full", label: "Full access", hint: "Runs commands without asking", icon: IconFlash },
];

/* ---------- Agent mark: affectUI's default agent icon, as in Collaboration Stream ---------- */
const WAVE = [0, 120, 240, 120, 240, 360, 240, 360, 480];
/** An agent's own 3×3 pattern, mirrored left to right, from its id – never fewer than five squares */
const pattern = (id: string) => {
  let h = 0;
  for (const c of id) h = (h * 31 + c.charCodeAt(0)) >>> 0;
  for (let k = 0; k < 64; k++) {
    const bits = (h >> (k % 26)) & 63;
    const cells = [0, 1, 2].flatMap((r) => {
      const a = (bits >> (r * 2)) & 1;
      const b = (bits >> (r * 2 + 1)) & 1;
      return [a, b, a];
    });
    if (cells.filter(Boolean).length >= 5) return cells;
    h = (h * 1103515245 + 12345) >>> 0;
  }
  return [1, 0, 1, 0, 1, 0, 1, 0, 1];
};
function AgentMark({ id, busy }: { id: string; busy?: boolean }) {
  return (
    <span className="ui-rcl__mark" data-busy={busy ? "" : undefined} aria-hidden="true">
      {pattern(id).map((on, i) => (
        <i key={i} data-on={on ? "" : undefined} style={{ animationDelay: `${WAVE[i]}ms` }} />
      ))}
    </span>
  );
}

// Words by the language's own rules, so Japanese or Thai, written without spaces, still count right
const segmenter = typeof Intl !== "undefined" && "Segmenter" in Intl ? new Intl.Segmenter(undefined, { granularity: "word" }) : null;
const words = (s: string) => {
  if (!s.trim()) return 0;
  if (!segmenter) return s.trim().split(/\s+/).length;
  let n = 0;
  for (const w of segmenter.segment(s)) if (w.isWordLike) n++;
  return n;
};
/** 0:14, 1:59, 1:02:05 – rounded once, so 119.6s reads 2:00 and never 1:60 */
const clock = (s: number) => {
  const t = Math.max(0, Math.round(s));
  const two = (v: number) => String(v).padStart(2, "0");
  const h = Math.floor(t / 3600);
  const m = Math.floor((t % 3600) / 60);
  return h ? `${h}:${two(m)}:${two(t % 60)}` : `${m}:${two(t % 60)}`;
};

export function RunControls({
  agent = { id: "agent", name: "Agent" },
  prompt,
  answer = "",
  status = "idle",
  steers = [],
  queue = [],
  mode: modeProp,
  defaultMode = "act",
  onModeChange,
  permission: permProp,
  defaultPermission = "ask",
  onPermissionChange,
  context,
  took,
  onSend,
  onSteer,
  onQueue,
  onUnqueue,
  onStop,
  onResume,
  onRetry,
  onDismiss,
  placeholder,
  className,
}: RunControlsProps) {
  const uid = useId().replace(/[^a-zA-Z0-9_-]/g, "");
  const [innerMode, setInnerMode] = useState(defaultMode);
  const mode = modeProp ?? innerMode;
  const setMode = (m: RunMode) => {
    setInnerMode(m);
    onModeChange?.(m);
  };
  const [innerPerm, setInnerPerm] = useState(defaultPermission);
  const permission = permProp ?? innerPerm;
  const setPermission = (p: RunPermission) => {
    setInnerPerm(p);
    onPermissionChange?.(p);
  };

  const running = status === "running";
  const cut = status === "stopped" || status === "error";
  const [text, setText] = useState("");
  const has = text.trim().length > 0;

  /* ---------- Sending ---------- */
  const field = useRef<HTMLTextAreaElement>(null);
  const clear = () => {
    setText("");
    field.current?.focus();
  };
  const send = () => {
    if (!has) return;
    onSend?.(text.trim());
    clear();
  };
  const steer = () => {
    if (!has) return;
    onSteer?.(text.trim());
    clear();
  };
  const queueIt = () => {
    if (!has) return;
    onQueue?.(text.trim());
    clear();
  };
  const onFieldKey = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      if (running) (e.altKey ? queueIt : steer)();
      else send();
    }
  };
  // Esc stops the run from anywhere inside the component (an open menu closes first)
  const onRootKey = (e: KeyboardEvent<HTMLElement>) => {
    if (e.key === "Escape" && running && !menu) {
      e.preventDefault();
      onStop?.();
    }
  };

  /* ---------- The log: it follows the answer while you're at its end ---------- */
  const log = useRef<HTMLDivElement>(null);
  const pinned = useRef(true);
  useLayoutEffect(() => {
    const el = log.current;
    if (el && pinned.current) el.scrollTop = el.scrollHeight;
  }, [answer, steers.length, status, prompt]);
  const onLogScroll = () => {
    const el = log.current;
    if (el) pinned.current = el.scrollHeight - el.scrollTop - el.clientHeight < 24;
  };
  useEffect(() => {
    pinned.current = true;
  }, [prompt]);

  /* ---------- Permission menu ---------- */
  const [menu, setMenu] = useState(false);
  const menuRef = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!menu) return;
    const items = () => [...(menuRef.current?.querySelectorAll<HTMLElement>("[role=menuitemradio]") ?? [])];
    items().find((i) => i.getAttribute("aria-checked") === "true")?.focus();
    const away = (e: PointerEvent) => {
      if (!menuRef.current?.contains(e.target as Node) && !trigger.current?.contains(e.target as Node)) setMenu(false);
    };
    document.addEventListener("pointerdown", away);
    return () => document.removeEventListener("pointerdown", away);
  }, [menu]);
  const onMenuKey = (e: KeyboardEvent<HTMLDivElement>) => {
    const items = [...(menuRef.current?.querySelectorAll<HTMLElement>("[role=menuitemradio]") ?? [])];
    const i = items.indexOf(document.activeElement as HTMLElement);
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      items[(i + (e.key === "ArrowDown" ? 1 : items.length - 1)) % items.length]?.focus();
    } else if (e.key === "Home" || e.key === "End") {
      e.preventDefault();
      items[e.key === "Home" ? 0 : items.length - 1]?.focus();
    } else if (e.key === "Escape" || e.key === "Tab") {
      if (e.key === "Escape") e.preventDefault();
      e.stopPropagation();
      setMenu(false);
      if (e.key === "Escape") trigger.current?.focus();
    }
  };
  const pick = (p: RunPermission) => {
    setPermission(p);
    setMenu(false);
    trigger.current?.focus();
  };
  const perm = PERMISSIONS.find((p) => p.id === permission) ?? PERMISSIONS[0];

  /* ---------- Mode: two radios, arrow keys move between them ---------- */
  const onModeKey = (e: KeyboardEvent<HTMLDivElement>) => {
    if (!["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"].includes(e.key)) return;
    e.preventDefault();
    const next = mode === "chat" ? "act" : "chat";
    setMode(next);
    (e.currentTarget.querySelector(`[data-mode="${next}"]`) as HTMLElement | null)?.focus();
  };

  /* ---------- The answer, with the steering notes where they landed ---------- */
  const marks = [...steers].filter((s) => s.at <= answer.length).sort((a, b) => a.at - b.at);
  const parts: ReactNode[] = [];
  let from = 0;
  marks.forEach((s, i) => {
    parts.push(<span key={`t${i}`}>{answer.slice(from, s.at)}</span>);
    parts.push(
      <span key={`s${i}`} className="ui-rcl__steer" title={`You steered: ${s.text}`}>
        <IconSteer />
        <span>{s.text}</span>
      </span>,
    );
    from = s.at;
  });
  parts.push(<span key="end">{answer.slice(from)}</span>);

  const state =
    status === "running" ? (answer ? (marks.length ? "Writing · steered" : "Writing") : "Thinking") : status === "stopped" ? "Stopped" : status === "error" ? "Connection lost" : status === "done" ? "Done" : "";
  const n = words(answer);
  const ctx = context === undefined ? null : Math.min(1, Math.max(0, context));
  const R = 6;
  const C = 2 * Math.PI * R;

  return (
    <section className={["ui-rcl", className].filter(Boolean).join(" ")} data-status={status} onKeyDown={onRootKey} aria-label={`${agent.name} run`}>
      <style href="ui-run-controls" precedence="default">
        {css}
      </style>

      {/* ----- The run: what you asked, and the answer as it streams ----- */}
      <div ref={log} className="ui-rcl__log" onScroll={onLogScroll} tabIndex={0} role="region" aria-label="Conversation">
        {prompt ? (
          <div className="ui-rcl__turn" key={prompt}>
            <p className="ui-rcl__you">{prompt}</p>
            <div className="ui-rcl__agent">
              <AgentMark id={agent.id} busy={running} />
              <span className="ui-rcl__name" title={agent.name}>
                {agent.name}
              </span>
              <span className="ui-rcl__state" data-tone={status === "error" ? "alert" : undefined}>
                {state}
              </span>
            </div>
            <div className="ui-rcl__answer" data-empty={answer ? undefined : ""}>
              {answer ? parts : running ? <span className="ui-rcl__dots" aria-hidden="true"><i /><i /><i /></span> : null}
              {running && answer && <span className="ui-rcl__caret" aria-hidden="true" />}
              {cut && answer && <span className="ui-rcl__cut" data-tone={status === "error" ? "alert" : undefined} aria-hidden="true" />}
            </div>
            {/* One row, always there, so nothing below moves when the run changes state */}
            <div className="ui-rcl__after">
              {running ? (
                <span className="ui-rcl__note" data-keys="">
                  <kbd>Esc</kbd> to stop
                </span>
              ) : cut ? (
                <>
                  <span className="ui-rcl__note">{n === 0 ? "Stopped before it answered" : status === "error" ? "Stopped mid-answer" : `Stopped at ${n} ${n === 1 ? "word" : "words"}`}</span>
                  <span className="ui-rcl__acts">
                    <button type="button" className="ui-rcl__act" data-main="" onClick={onResume}>
                      <IconPlay />
                      Resume
                    </button>
                    <button type="button" className="ui-rcl__act" onClick={onRetry}>
                      <IconRetry />
                      Retry
                    </button>
                    <button type="button" className="ui-rcl__act" onClick={onDismiss}>
                      <IconClose />
                      Dismiss
                    </button>
                  </span>
                </>
              ) : status === "done" ? (
                <>
                  <span className="ui-rcl__note">{took !== undefined ? `Done in ${clock(took)}` : "Done"}</span>
                  <span className="ui-rcl__acts">
                    <button type="button" className="ui-rcl__act" onClick={onRetry}>
                      <IconRetry />
                      Retry
                    </button>
                  </span>
                </>
              ) : null}
            </div>
          </div>
        ) : (
          <div className="ui-rcl__empty">
            <AgentMark id={agent.id} />
            <p>Ask {agent.name} anything – steer it or stop it while it works.</p>
          </div>
        )}
      </div>

      {/* ----- The composer ----- */}
      <div className="ui-rcl__composer">
        {queue.length > 0 && (
          <ul className="ui-rcl__queue" data-more={queue.length > 4 ? "" : undefined} aria-label="Queued messages">
            {queue.map((q, i) => (
              <li key={q.id} className="ui-rcl__queued">
                <IconQueue />
                <span className="ui-rcl__queued-text" title={q.text}>
                  {q.text}
                </span>
                <span className="ui-rcl__queued-n">{i === 0 ? "Next" : `#${i + 1}`}</span>
                <button type="button" className="ui-rcl__icon" aria-label={`Remove “${q.text}” from the queue`} onClick={() => onUnqueue?.(q.id)}>
                  <IconClose />
                </button>
              </li>
            ))}
          </ul>
        )}

        <div className="ui-rcl__write" onClick={() => field.current?.focus()}>
          <textarea
            ref={field}
            className="ui-rcl__field"
            rows={2}
            value={text}
            placeholder={placeholder ?? (running ? "Steer the agent, or queue what's next…" : "Ask the agent…")}
            aria-label={running ? "Steer or queue a message" : "Message"}
            aria-describedby={`${uid}-keys`}
            onChange={(e) => setText(e.target.value)}
            onKeyDown={onFieldKey}
          />
          <span id={`${uid}-keys`} className="ui-rcl__sr">
            {running ? "Enter steers the agent now, Option Enter queues the message, Escape stops the run" : "Enter sends, Shift Enter adds a line"}
          </span>

          <div className="ui-rcl__tools">
            <div className="ui-rcl__left">
              <div className="ui-rcl__mode" role="radiogroup" aria-label="Mode" onKeyDown={onModeKey}>
                {(["chat", "act"] as const).map((m) => (
                  <button
                    key={m}
                    type="button"
                    role="radio"
                    data-mode={m}
                    aria-checked={mode === m}
                    tabIndex={mode === m ? 0 : -1}
                    onClick={(e) => {
                      e.stopPropagation();
                      setMode(m);
                    }}
                  >
                    {m === "chat" ? "Chat" : "Act"}
                  </button>
                ))}
              </div>

              <div className="ui-rcl__perm-wrap">
                <button
                  ref={trigger}
                  type="button"
                  className="ui-rcl__perm"
                  data-tone={permission === "full" ? "alert" : undefined}
                  aria-label={`Permissions: ${perm.label}`}
                  aria-haspopup="menu"
                  aria-expanded={menu}
                  aria-controls={`${uid}-menu`}
                  disabled={mode === "chat"}
                  title={mode === "chat" ? "Chat only answers – it never changes anything" : perm.hint}
                  onClick={(e) => {
                    e.stopPropagation();
                    setMenu((v) => !v);
                  }}
                >
                  <perm.icon />
                  <span className="ui-rcl__perm-label">{perm.label}</span>
                  <IconChevron />
                </button>
                {menu && (
                  <div ref={menuRef} id={`${uid}-menu`} className="ui-rcl__menu" role="menu" aria-label="What the agent may do" onKeyDown={onMenuKey} onClick={(e) => e.stopPropagation()}>
                    {PERMISSIONS.map((p) => (
                      <button key={p.id} type="button" role="menuitemradio" aria-checked={p.id === permission} tabIndex={-1} className="ui-rcl__item" data-tone={p.id === "full" ? "alert" : undefined} onClick={() => pick(p.id)}>
                        <span className="ui-rcl__item-icon">
                          <p.icon />
                        </span>
                        <span className="ui-rcl__item-text">
                          <span>{p.label}</span>
                          <span>{p.hint}</span>
                        </span>
                        <span className="ui-rcl__item-check">{p.id === permission && <IconCheck />}</span>
                      </button>
                    ))}
                  </div>
                )}
              </div>
            </div>

            <div className="ui-rcl__right">
              {ctx !== null && (
                <span className="ui-rcl__ctx" data-high={ctx >= 0.8 ? "" : undefined} title={`${Math.round(ctx * 100)}% of the context window in use`}>
                  <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true">
                    <circle cx="8" cy="8" r={R} className="ui-rcl__ctx-track" />
                    <circle cx="8" cy="8" r={R} className="ui-rcl__ctx-fill" strokeDasharray={`${C * ctx} ${C}`} transform="rotate(-90 8 8)" />
                  </svg>
                  <span>{Math.round(ctx * 100)}%</span>
                  <span className="ui-rcl__sr"> of the context in use</span>
                </span>
              )}

              {/* The buttons swap in place: Send – Stop – Queue and Steer */}
              {running && has ? (
                <>
                  <button type="button" className="ui-rcl__btn" onClick={(e) => (e.stopPropagation(), queueIt())} title="Queue for when the run is done (⌥ Enter)">
                    <IconQueue />
                    Queue
                  </button>
                  <button type="button" className="ui-rcl__btn" data-solid="" onClick={(e) => (e.stopPropagation(), steer())} title="Steer the agent now (Enter)">
                    <IconSteer />
                    Steer
                  </button>
                </>
              ) : running ? (
                <button type="button" className="ui-rcl__round" data-stop="" aria-label="Stop the run (Esc)" title="Stop (Esc)" onClick={(e) => (e.stopPropagation(), onStop?.())}>
                  <IconStop />
                </button>
              ) : (
                <button type="button" className="ui-rcl__round" aria-label="Send (Enter)" title="Send (Enter)" disabled={!has} onClick={(e) => (e.stopPropagation(), send())}>
                  <IconUp />
                </button>
              )}
            </div>
          </div>
        </div>
      </div>

      <p className="ui-rcl__sr" role="status" aria-live="polite">
        {state && `${agent.name}: ${state}`}
        {queue.length ? `, ${queue.length} queued` : ""}
      </p>
    </section>
  );
}

const css = /* css */ `
.ui-rcl {
  /* Every color is a design system token (--aui-*, see the Design System page); the fallbacks are the classic values */
  --ui-rcl-tray: var(--aui-subtle, #f0f0f0);
  --ui-rcl-card: var(--aui-surface, #ffffff);
  --ui-rcl-pop: var(--aui-overlay, #ffffff);
  --ui-rcl-ink: var(--aui-ink, #171717);
  --ui-rcl-muted: var(--aui-muted, #8f8f8f);
  --ui-rcl-faint: var(--aui-placeholder, #b5b5b5);
  --ui-rcl-line: var(--aui-border, #e6e6e8);
  --ui-rcl-hair: var(--aui-border-strong, #d4d4d8);
  --ui-rcl-subtle: var(--aui-subtle, #f0f0f0);
  --ui-rcl-solid: var(--aui-primary, #171717);
  --ui-rcl-on-solid: var(--aui-on-primary, #ffffff);
  --ui-rcl-blue: var(--aui-blue, #0190fe);
  --ui-rcl-info: var(--aui-info, #0070d6);
  --ui-rcl-warn: var(--aui-orange, #f28a2e);
  --ui-rcl-alert: var(--aui-danger, #c4320a);
  --ui-rcl-alert-soft: var(--aui-danger-soft, rgba(240, 68, 56, 0.1));
  /* The agent mark keeps the one agent blue the library uses for it everywhere */
  --ui-rcl-mark: rgba(0, 96, 226, 0.78);
  --ui-rcl-focus: var(--aui-focus, rgba(0, 96, 226, 0.7));
  --ui-rcl-shadow: var(--aui-shadow-card, 0 0 0 1px #ececec, 0 1px 2px rgba(0, 0, 0, 0.04));
  --ui-rcl-shadow-pop: var(--aui-shadow-popover, 0 0 0 1px rgba(0, 0, 0, 0.06), 0 18px 40px -12px rgba(0, 0, 0, 0.18), 0 4px 12px -4px rgba(0, 0, 0, 0.06));
  --ui-rcl-ease: var(--aui-ease, cubic-bezier(0.22, 1, 0.36, 1));
  /* Derived from the tokens */
  --ui-rcl-wash: color-mix(in srgb, var(--ui-rcl-ink) 6%, transparent);
  --ui-rcl-steer-bg: color-mix(in srgb, var(--ui-rcl-blue) 11%, transparent);
  box-sizing: border-box;
  display: flex;
  flex-direction: column;
  gap: 4px;
  width: 100%;
  min-width: 0;
  padding: 4px;
  border-radius: calc(var(--aui-radius-lg, 16px) + 4px);
  background: var(--ui-rcl-tray);
  container: ui-rcl / inline-size;
  font-family: var(--aui-font, "Inter", "InterVariable", ui-sans-serif, system-ui, -apple-system, "Segoe UI", Roboto, sans-serif);
  font-size: 14px;
  line-height: 20px;
  letter-spacing: -0.006em;
  color: var(--ui-rcl-ink);
  -webkit-font-smoothing: antialiased;
}
:where(.dark, [data-theme="dark"]) .ui-rcl {
  --ui-rcl-tray: var(--aui-subtle, #111113);
  --ui-rcl-card: var(--aui-surface, #19191b);
  --ui-rcl-pop: var(--aui-overlay, #19191b);
  --ui-rcl-ink: var(--aui-ink, #ededed);
  --ui-rcl-muted: var(--aui-muted, #8b8b92);
  --ui-rcl-faint: var(--aui-placeholder, #5c5c63);
  --ui-rcl-line: var(--aui-border, #2a2a2e);
  --ui-rcl-hair: var(--aui-border-strong, #3a3a40);
  --ui-rcl-subtle: var(--aui-subtle, #111113);
  --ui-rcl-solid: var(--aui-primary, #ededed);
  --ui-rcl-on-solid: var(--aui-on-primary, #161618);
  --ui-rcl-blue: var(--aui-blue, #4fb0fe);
  --ui-rcl-info: var(--aui-info, #4fb0fe);
  --ui-rcl-warn: var(--aui-orange, #f2a15c);
  --ui-rcl-alert: var(--aui-danger, #ff8a7a);
  --ui-rcl-alert-soft: var(--aui-danger-soft, rgba(255, 107, 95, 0.14));
  --ui-rcl-mark: rgba(77, 141, 255, 0.85);
  --ui-rcl-focus: var(--aui-focus, rgba(77, 141, 255, 0.8));
  --ui-rcl-shadow: var(--aui-shadow-card, 0 0 0 1px #2a2a2e, 0 1px 2px rgba(0, 0, 0, 0.2));
  --ui-rcl-shadow-pop: var(--aui-shadow-popover, 0 0 0 1px rgba(255, 255, 255, 0.06), 0 18px 40px -12px rgba(0, 0, 0, 0.6));
  --ui-rcl-steer-bg: color-mix(in srgb, var(--ui-rcl-blue) 16%, transparent);
}
.ui-rcl *, .ui-rcl *::before, .ui-rcl *::after { box-sizing: border-box; }
:where(.ui-rcl) :where(p, ul) { margin: 0; padding: 0; list-style: none; }
:where(.ui-rcl) button { margin: 0; padding: 0; border: 0; background: none; font: inherit; color: inherit; cursor: pointer; }
.ui-rcl svg { display: block; flex: none; }
.ui-rcl button:focus-visible { outline: 2px solid var(--ui-rcl-focus); outline-offset: 2px; }
.ui-rcl__sr { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); white-space: nowrap; }

/* ----- The run: a fixed height that scrolls and fades at its top, so the card never grows while it streams ----- */
.ui-rcl__log { position: relative; height: 252px; overflow-y: auto; overscroll-behavior: contain; scrollbar-width: none; padding: 16px 16px 8px; border-radius: var(--aui-radius-lg, 16px); background: var(--ui-rcl-card); box-shadow: var(--ui-rcl-shadow); outline: none; }
.ui-rcl__log::-webkit-scrollbar { display: none; }
.ui-rcl__log:focus-visible { outline: 2px solid var(--ui-rcl-focus); outline-offset: 2px; }
.ui-rcl__turn { display: flex; flex-direction: column; min-height: 100%; animation: ui-rcl-rise 420ms var(--ui-rcl-ease) both; }
.ui-rcl__you { align-self: flex-end; max-width: 82%; padding: 8px 13px; border-radius: 16px; border-end-end-radius: 5px; background: var(--ui-rcl-subtle); overflow-wrap: anywhere; white-space: pre-wrap; }
.ui-rcl__agent { display: flex; align-items: center; gap: 8px; height: 20px; margin-top: 14px; font-size: 12.5px; line-height: 16px; }
.ui-rcl__name { min-width: 0; overflow: hidden; white-space: nowrap; text-overflow: ellipsis; font-weight: 600; color: var(--ui-rcl-ink); }
.ui-rcl__state { flex: none; color: var(--ui-rcl-muted); }
.ui-rcl__state[data-tone="alert"] { color: var(--ui-rcl-alert); }
.ui-rcl__answer { flex: 1; margin-top: 6px; padding-inline-start: 24px; overflow-wrap: anywhere; white-space: pre-wrap; color: var(--ui-rcl-ink); }
/* The steering note drops into the answer where it landed – the one motion that catches the eye */
.ui-rcl__steer { display: inline-flex; align-items: center; gap: 4px; max-width: 100%; margin: 0 4px; padding: 0 8px 0 6px; border-radius: 999px; background: var(--ui-rcl-steer-bg); font-size: 12.5px; line-height: 20px; color: var(--ui-rcl-info); vertical-align: 1px; white-space: nowrap; animation: ui-rcl-drop 560ms var(--ui-rcl-ease) both; }
.ui-rcl__steer > span { overflow: hidden; text-overflow: ellipsis; }
.ui-rcl__caret { display: inline-block; width: 7px; height: 14px; margin-left: 2px; border-radius: 2px; background: var(--ui-rcl-ink); vertical-align: -2px; animation: ui-rcl-caret 1s ease-in-out infinite; }
.ui-rcl__cut { display: inline-block; width: 2px; height: 14px; margin-left: 3px; border-radius: 1px; background: var(--ui-rcl-faint); vertical-align: -2px; }
.ui-rcl__cut[data-tone="alert"] { background: var(--ui-rcl-alert); }
.ui-rcl__dots { display: inline-flex; gap: 4px; padding-top: 6px; }
.ui-rcl__dots > i { width: 5px; height: 5px; border-radius: 50%; background: var(--ui-rcl-faint); animation: ui-rcl-dot 1.2s ease-in-out infinite; }
.ui-rcl__dots > i:nth-child(2) { animation-delay: 0.15s; }
.ui-rcl__dots > i:nth-child(3) { animation-delay: 0.3s; }
.ui-rcl__after { display: flex; align-items: center; justify-content: space-between; gap: 8px; min-height: 28px; margin-top: 10px; padding-inline-start: 24px; }
.ui-rcl__note { min-width: 0; overflow: hidden; font-size: 12px; line-height: 16px; color: var(--ui-rcl-muted); white-space: nowrap; text-overflow: ellipsis; animation: ui-rcl-fade 240ms ease both; }
.ui-rcl__note kbd { display: inline-block; min-width: 20px; margin-inline-end: 2px; padding: 0 4px; border-radius: 4px; background: var(--ui-rcl-subtle); box-shadow: inset 0 0 0 0.5px var(--ui-rcl-hair); font: inherit; font-size: 11px; text-align: center; }
.ui-rcl__acts { display: flex; flex: none; gap: 2px; animation: ui-rcl-fade 240ms ease both; }
.ui-rcl__act { display: inline-flex; align-items: center; gap: 5px; height: 30px; padding: 0 11px 0 9px; border-radius: 999px; font-size: 13px; font-weight: 500; color: var(--ui-rcl-muted); transition: background-color 160ms ease, color 160ms ease; }
.ui-rcl__act:hover { background: var(--ui-rcl-wash); color: var(--ui-rcl-ink); }
.ui-rcl__act[data-main] { background: var(--ui-rcl-solid); color: var(--ui-rcl-on-solid); }
.ui-rcl__act[data-main]:hover { opacity: 0.88; }
.ui-rcl__empty { display: grid; place-items: center; align-content: center; gap: 10px; height: 100%; padding: 0 24px; text-align: center; color: var(--ui-rcl-muted); }

/* ----- The composer: a white writing area on a soft tray, the queue above it ----- */
/* On the tray: the queue right on the gray, the field as a white panel */
.ui-rcl__composer { padding: 0; }
.ui-rcl__queue { display: grid; grid-template-columns: minmax(0, 1fr); max-height: 128px; overflow-y: auto; overscroll-behavior: contain; scrollbar-width: none; padding: 2px 6px 4px; }
/* Four rows show; more scroll inside, faded at the bottom, so the composer never grows past them */
.ui-rcl__queue::-webkit-scrollbar { display: none; }
.ui-rcl__queue[data-more] { -webkit-mask: linear-gradient(#000 calc(100% - 16px), transparent); mask: linear-gradient(#000 calc(100% - 16px), transparent); }
.ui-rcl .ui-rcl__queue .ui-rcl__icon:focus-visible { outline-offset: -2px; }
.ui-rcl__queued { display: flex; align-items: center; gap: 8px; height: 30px; padding: 0 2px 0 8px; font-size: 12.5px; color: var(--ui-rcl-muted); animation: ui-rcl-rise 360ms var(--ui-rcl-ease) both; }
.ui-rcl__queued-text { flex: 1; min-width: 0; overflow: hidden; color: var(--ui-rcl-ink); white-space: nowrap; text-overflow: ellipsis; }
.ui-rcl__queued-n { flex: none; font-size: 11.5px; color: var(--ui-rcl-faint); font-variant-numeric: tabular-nums; }
.ui-rcl__icon { display: grid; flex: none; place-items: center; width: 24px; height: 24px; border-radius: 6px; color: var(--ui-rcl-muted); transition: background-color 160ms ease, color 160ms ease; }
.ui-rcl__icon:hover { background: var(--ui-rcl-wash); color: var(--ui-rcl-ink); }
/* No ring on the text field – its edge firms up instead */
.ui-rcl__write { padding: 12px 10px 10px; border-radius: var(--aui-radius-lg, 16px); background: var(--ui-rcl-card); box-shadow: var(--ui-rcl-shadow); cursor: text; transition: box-shadow 160ms ease; }
.ui-rcl__write:focus-within { box-shadow: 0 0 0 1px var(--ui-rcl-hair), 0 1px 2px rgba(0, 0, 0, 0.04); }
.ui-rcl__field { display: block; width: 100%; height: 40px; margin: 0; padding: 0 4px; border: 0; outline: 0; background: transparent; font: inherit; color: var(--ui-rcl-ink); resize: none; scrollbar-width: none; caret-color: var(--ui-rcl-blue); }
.ui-rcl__field::placeholder { color: var(--ui-rcl-faint); opacity: 1; }
.ui-rcl__tools { display: flex; align-items: center; justify-content: space-between; gap: 8px; margin-top: 8px; }
.ui-rcl__left, .ui-rcl__right { display: flex; align-items: center; gap: 6px; min-width: 0; }
.ui-rcl__right { flex: none; }
/* Mode: a small track with the picked one raised */
.ui-rcl__mode { display: flex; flex: none; padding: 2px; border-radius: var(--aui-radius, 7px); background: var(--ui-rcl-subtle); box-shadow: inset 0 0 0 1px var(--ui-rcl-line); }
.ui-rcl__mode > button { height: 24px; padding: 0 10px; border-radius: calc(var(--aui-radius, 7px) - 2px); font-size: 13px; font-weight: 500; color: var(--ui-rcl-muted); transition: background-color 180ms ease, color 180ms ease, box-shadow 180ms ease; }
.ui-rcl__mode > button[aria-checked="true"] { background: var(--ui-rcl-card); color: var(--ui-rcl-ink); box-shadow: var(--ui-rcl-shadow); }
.ui-rcl__mode > button:focus-visible { outline-offset: -2px; }
.ui-rcl__perm-wrap { position: relative; min-width: 0; }
.ui-rcl__perm { display: inline-flex; align-items: center; gap: 6px; max-width: 100%; height: 28px; padding: 0 8px; border-radius: var(--aui-radius, 7px); font-size: 12.5px; color: var(--ui-rcl-muted); white-space: nowrap; transition: background-color 160ms ease, color 160ms ease, opacity 160ms ease; }
.ui-rcl__perm-label { overflow: hidden; text-overflow: ellipsis; }
.ui-rcl__perm:hover:not(:disabled), .ui-rcl__perm[aria-expanded="true"] { background: var(--ui-rcl-wash); color: var(--ui-rcl-ink); }
.ui-rcl__perm[data-tone="alert"] { color: var(--ui-rcl-alert); }
.ui-rcl__perm[data-tone="alert"]:hover:not(:disabled) { background: var(--ui-rcl-alert-soft); }
.ui-rcl__perm:disabled { opacity: 0.45; cursor: default; }
.ui-rcl__menu { position: absolute; bottom: calc(100% + 6px); inset-inline-start: 0; z-index: 5; display: grid; width: 272px; padding: 5px; border-radius: var(--aui-radius-lg, 16px); background: var(--ui-rcl-pop); box-shadow: var(--ui-rcl-shadow-pop); transform-origin: bottom left; animation: ui-rcl-menu 180ms var(--ui-rcl-ease) both; }
.ui-rcl__item { display: flex; align-items: center; gap: 10px; padding: 7px 9px; border-radius: calc(var(--aui-radius-lg, 16px) - 5px); text-align: start; transition: background-color 120ms ease; }
.ui-rcl__item:hover, .ui-rcl__item:focus-visible { background: var(--ui-rcl-wash); }
.ui-rcl .ui-rcl__item:focus-visible { outline-offset: -2px; }
.ui-rcl__item-icon { display: grid; place-items: center; width: 16px; color: var(--ui-rcl-muted); }
.ui-rcl__item[data-tone="alert"] .ui-rcl__item-icon { color: var(--ui-rcl-alert); }
.ui-rcl__item-text { display: grid; flex: 1; min-width: 0; }
.ui-rcl__item-text > span:first-child { font-size: 13px; color: var(--ui-rcl-ink); }
.ui-rcl__item-text > span:last-child { font-size: 12px; line-height: 16px; color: var(--ui-rcl-muted); }
.ui-rcl__item-check { display: grid; place-items: center; width: 16px; color: var(--ui-rcl-ink); }
/* Context: a small ring, orange once it's nearly full */
.ui-rcl__ctx { display: inline-flex; align-items: center; gap: 5px; height: 28px; padding: 0 6px; font-size: 12px; color: var(--ui-rcl-muted); font-variant-numeric: tabular-nums; }
.ui-rcl__ctx-track { fill: none; stroke: var(--ui-rcl-line); stroke-width: 2; }
.ui-rcl__ctx-fill { fill: none; stroke: var(--ui-rcl-muted); stroke-width: 2; stroke-linecap: round; transition: stroke-dasharray 400ms var(--ui-rcl-ease), stroke 200ms ease; }
.ui-rcl__ctx[data-high] { color: var(--ui-rcl-warn); }
.ui-rcl__ctx[data-high] .ui-rcl__ctx-fill { stroke: var(--ui-rcl-warn); }
/* Send, Stop, Queue and Steer */
.ui-rcl__round { display: grid; flex: none; place-items: center; width: 30px; height: 30px; border-radius: 50%; background: var(--ui-rcl-solid); color: var(--ui-rcl-on-solid); transition: background-color 160ms ease, opacity 160ms ease, transform 160ms var(--ui-rcl-ease); animation: ui-rcl-pop 260ms var(--ui-rcl-ease) both; }
.ui-rcl__round:active:not(:disabled) { transform: scale(0.92); }
.ui-rcl__round:disabled { background: var(--ui-rcl-wash); color: var(--ui-rcl-faint); cursor: default; }
.ui-rcl__btn { display: inline-flex; flex: none; align-items: center; gap: 5px; height: 30px; padding: 0 12px 0 10px; border-radius: 999px; font-size: 13px; font-weight: 500; color: var(--ui-rcl-muted); transition: background-color 160ms ease, color 160ms ease, opacity 160ms ease; animation: ui-rcl-pop 260ms var(--ui-rcl-ease) both; }
.ui-rcl__btn:hover { background: var(--ui-rcl-wash); color: var(--ui-rcl-ink); }
.ui-rcl__btn[data-solid] { background: var(--ui-rcl-solid); color: var(--ui-rcl-on-solid); }
.ui-rcl__btn[data-solid]:hover { opacity: 0.88; }

/* ----- Agent mark: its own 3×3 pattern in blue; a wave twinkles across it while it works ----- */
.ui-rcl__mark { display: grid; flex: none; grid-template-columns: repeat(3, 3px); grid-auto-rows: 3px; gap: 1.5px; place-content: center; width: 16px; height: 16px; }
.ui-rcl__mark > i { border-radius: 0.75px; background: var(--ui-rcl-mark); opacity: 0; transition: opacity 240ms ease; }
.ui-rcl__mark > i[data-on] { opacity: 1; }
.ui-rcl__mark[data-busy] > i { animation: ui-rcl-pixel 1.2s ease-in-out infinite both; }
.ui-rcl__mark[data-busy] > i:not([data-on]) { opacity: 0.16; }

@keyframes ui-rcl-pixel { 0%, 100% { opacity: 1; } 50% { opacity: 0.2; } }
@keyframes ui-rcl-caret { 0%, 100% { opacity: 1; } 50% { opacity: 0.25; } }
@keyframes ui-rcl-dot { 0%, 100% { opacity: 0.3; transform: translateY(0); } 50% { opacity: 1; transform: translateY(-2px); } }
@keyframes ui-rcl-drop { from { opacity: 0; transform: translateY(-10px) scale(0.92); filter: blur(3px); } }
@keyframes ui-rcl-rise { from { opacity: 0; transform: translateY(6px); filter: blur(2px); } }
@keyframes ui-rcl-fade { from { opacity: 0; } }
@keyframes ui-rcl-pop { from { opacity: 0; transform: scale(0.9); } }
@keyframes ui-rcl-menu { from { opacity: 0; transform: translateY(4px) scale(0.97); } }

/* Narrow: the permission keeps its icon, the context its ring */
@container ui-rcl (max-width: 420px) {
  .ui-rcl__perm-label, .ui-rcl__ctx > span:not(.ui-rcl__sr) { display: none; }
  .ui-rcl__log { height: 280px; padding: 14px 12px 8px; }
  .ui-rcl__answer, .ui-rcl__after { padding-inline-start: 0; }
  .ui-rcl__after { flex-wrap: wrap; }
  /* The menu hangs from the toolbar's left edge, so it never runs past the card */
  .ui-rcl__tools { position: relative; }
  .ui-rcl__perm-wrap { position: static; }
  .ui-rcl__menu { width: min(272px, calc(100cqw - 24px)); }
}

/* Touch screens have no Esc key – the hint goes, the Stop button stays */
@media (hover: none) and (pointer: coarse) {
  .ui-rcl__note[data-keys] { display: none; }
}

@media (prefers-reduced-motion: reduce) {
  .ui-rcl *, .ui-rcl *::before, .ui-rcl *::after { animation: none !important; transition: none !important; }
}
`;
