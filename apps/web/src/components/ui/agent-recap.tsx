"use client";

/*
 * affectUI Pro – licensed under https://www.affectui.com/license, not under this project's open-source license. Don't copy it out of this project.
 */
import { useEffect, useId, useMemo, useRef, useState, type CSSProperties, type ReactNode } from "react";

/*
 * Agent Recap – what the agents did while you were away, in a single self-contained file.
 *   · the night as a small line chart: a peak wherever something happened, a dot on each peak, the area fading out
 *     below. When it opens the line draws itself from left to right, dots pop in as it passes and the counts count along
 *   · three lanes like a board – what needs you (with its action right on the card), what failed (with Retry) and
 *     what's done – white cards on a gray tray, under a white panel with the chart
 *   · acting on a card swaps its last line in place – "Approved", with Undo – so nothing jumps; the counts follow
 *   · point at a card and its dot lights up on the chart, point at a dot and its card does
 * The styles are injected below, so no extra files are needed.
 */

export type RecapKind = "needs" | "failed" | "done";

export type RecapEvent = {
  id: string;
  /** When it happened – a Date, an ISO string or ms */
  at: Date | string | number;
  kind: RecapKind;
  title: string;
  /** One short line under it – who did it, why it needs you, what went wrong */
  detail?: string;
  /** A small mark – the company's or agent's logo */
  logo?: ReactNode;
  /** Done: how many of it, as a tag – e.g. 38 tickets. Also makes its peak taller */
  count?: number;
  /** Needs you: the main action – defaults to "Approve" */
  action?: string;
  /** Needs you: what the card says once it's done – defaults to "Done" */
  doneLabel?: string;
};

export type AgentRecapProps = {
  events: RecapEvent[];
  /** When you left – the chart starts here */
  since: Date | string | number;
  /** Now – the chart ends here; defaults to the time it renders */
  until?: Date | string | number;
  title?: string;
  /**
   * The main action on a card (Approve, Retry …) or "review" for the second button. Return a promise to show the card
   * working until it settles – a rejected one puts the card back
   */
  onAction?: (event: RecapEvent, action: "primary" | "review") => void | Promise<unknown>;
  /** Undo – on a card that was acted on, or on something an agent did (a done card) */
  onUndo?: (event: RecapEvent) => void;
  /** Redo on a done card that was undone */
  onRedo?: (event: RecapEvent) => void;
  /** Cards per lane at most – the lanes stay the same height */
  limit?: number;
  /** The lanes under the chart – false leaves a summary strip: the counts and the chart */
  board?: boolean;
  /** Length of the replay of the night, ms – 0 shows everything at once */
  replay?: number;
  locale?: string;
  /** The event under the pointer (or focused) changed – null when it leaves, e.g. to highlight it elsewhere */
  onHover?: (event: RecapEvent | null) => void;
  className?: string;
};

/** Open; being acted on; acted on (needs, failed); taken back (done) */
type State = "open" | "working" | "resolved" | "undone";

const ms = (v: Date | string | number) => (v instanceof Date ? v.getTime() : typeof v === "number" ? v : new Date(v).getTime());
const span = (a: number, b: number) => {
  const m = Math.max(0, Math.round((b - a) / 60000));
  const h = Math.floor(m / 60);
  return h ? `${h}h ${m % 60 ? `${m % 60}m` : ""}`.trim() : `${m}m`;
};

const EMPTY: Record<RecapKind, string> = { needs: "Nothing needs you", failed: "Nothing failed", done: "Nothing done yet" };
const LANES: { kind: RecapKind; label: string }[] = [
  { kind: "needs", label: "Needs you" },
  { kind: "failed", label: "Failed" },
  { kind: "done", label: "Done" },
];

/* The chart: a bump per event, summed – peaks where things happened */
const W = 1000;
const H = 100;
const TOP = 14;
const SAMPLES = 120;
const WIDTH = 0.022;
const weight = (e: RecapEvent) => (e.kind === "done" ? 0.7 + Math.log10((e.count ?? 1) + 1) * 0.45 : 1.05);

function curve(points: { t: number; w: number }[]) {
  const at = (x: number) => points.reduce((s, p) => s + p.w * Math.exp(-((x - p.t) ** 2) / (2 * WIDTH * WIDTH)), 0) + 0.04;
  const ys = Array.from({ length: SAMPLES + 1 }, (_, i) => at(i / SAMPLES));
  const max = Math.max(...ys, 0.2);
  const y = (v: number) => H - 2 - (v / max) * (H - TOP - 2);
  // Catmull-Rom through the samples, as cubic Béziers
  const pts = ys.map((v, i) => [(i / SAMPLES) * W, y(v)] as const);
  let d = `M ${pts[0][0]} ${pts[0][1]}`;
  for (let i = 0; i < pts.length - 1; i++) {
    const p0 = pts[Math.max(0, i - 1)];
    const [x1, y1] = pts[i];
    const [x2, y2] = pts[i + 1];
    const p3 = pts[Math.min(pts.length - 1, i + 2)];
    d += ` C ${x1 + (x2 - p0[0]) / 6} ${y1 + (y2 - p0[1]) / 6}, ${x2 - (p3[0] - x1) / 6} ${y2 - (p3[1] - y1) / 6}, ${x2} ${y2}`;
  }
  return { line: d, area: `${d} L ${W} ${H} L 0 ${H} Z`, yAt: (t: number) => y(at(t)) / H };
}

export function AgentRecap({
  events,
  since,
  until,
  title = "While you were away",
  onAction,
  onUndo,
  onRedo,
  limit = 3,
  board = true,
  replay = 1800,
  locale,
  onHover,
  className,
}: AgentRecapProps) {
  const id = "ui-rca" + useId().replace(/[^a-zA-Z0-9_-]/g, "");
  const start = ms(since);
  // A given `until` is followed as it moves (a live clock slides the chart's right edge); without one, the moment it opened
  const [opened] = useState(() => Date.now());
  const end = until !== undefined ? ms(until) : opened;
  const total = Math.max(1, end - start);
  const time = useMemo(() => new Intl.DateTimeFormat(locale, { hour: "numeric", minute: "2-digit" }), [locale]);

  // Every event with where it sits on the chart (0–1), in time order
  const list = useMemo(
    () =>
      events
        // An event without a readable time can't sit on the chart – it's left out rather than breaking the line
        .filter((e) => Number.isFinite(ms(e.at)))
        .map((e) => ({ e, t: Math.min(1, Math.max(0, (ms(e.at) - start) / total)) }))
        .sort((a, b) => a.t - b.t),
    [events, start, total],
  );
  const chart = useMemo(() => curve(list.map(({ e, t }) => ({ t, w: weight(e) }))), [list]);

  // The replay: a playhead from 0 to 1, eased out
  const [head, setHead] = useState(replay > 0 ? 0 : 1);
  useEffect(() => {
    if (replay <= 0 || window.matchMedia("(prefers-reduced-motion: reduce)").matches) return setHead(1);
    let raf = 0;
    const t0 = performance.now();
    const tick = (now: number) => {
      const p = Math.min(1, (now - t0) / replay);
      setHead(1 - Math.pow(1 - p, 3));
      if (p < 1) raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    // Frames don't run in a background tab – by the time the replay is over, show everything anyway
    const done = window.setTimeout(() => setHead(1), replay + 150);
    return () => {
      cancelAnimationFrame(raf);
      window.clearTimeout(done);
    };
  }, [replay]);

  const [state, setState] = useState<Record<string, State>>({});
  const [hot, setHot] = useState<string | null>(null);
  const hover = useRef(onHover);
  hover.current = onHover;
  useEffect(() => {
    hover.current?.(hot ? (events.find((e) => e.id === hot) ?? null) : null);
  }, [hot]); // eslint-disable-line react-hooks/exhaustive-deps
  const [cursor, setCursor] = useState<number | null>(null);
  const stateOf = (key: string): State => state[key] ?? "open";
  const set = (key: string, s: State) => setState((x) => ({ ...x, [key]: s }));

  // Keyboard: the button that was pressed goes away (Approve → Undo), so focus moves to the one that takes its place,
  // and a polite live region says what happened
  const root = useRef<HTMLElement>(null);
  // Moved by a key or the pointer – a click keeps focus where the browser puts it, so no ring appears on its own
  const byKey = useRef(false);
  const focusNext = useRef<{ id: string; to: "main" | "undo" | "redo" } | null>(null);
  const [said, setSaid] = useState("");
  const after = (e: RecapEvent, s: State, to: "main" | "undo" | "redo", message: string) => {
    focusNext.current = byKey.current ? { id: e.id, to } : null;
    set(e.id, s);
    setSaid(message);
  };
  useEffect(() => {
    const next = focusNext.current;
    const el = root.current;
    if (!next || !el) return;
    const target = el.querySelector<HTMLElement>(`[data-card-id="${CSS.escape(next.id)}"] [data-focus="${next.to}"]`);
    if (!target) return;
    focusNext.current = null;
    // Only when focus was in here (or got lost with the removed button) – never steal it from elsewhere
    const active = document.activeElement;
    if (!active || active === document.body || el.contains(active)) target.focus();
  });
  const actionOf = (e: RecapEvent) => (e.kind === "failed" ? "Retry" : (e.action ?? "Approve"));
  const doneText = (e: RecapEvent) => (e.kind === "failed" ? "Fixed" : (e.doneLabel ?? "Done"));

  const act = (e: RecapEvent, action: "primary" | "review") => {
    if (action === "review") return void onAction?.(e, "review");
    const out = onAction?.(e, "primary");
    if (out && typeof (out as Promise<unknown>).then === "function") {
      focusNext.current = null;
      set(e.id, "working");
      setSaid(`${e.kind === "failed" ? "Retrying" : "Working on"}: ${e.title}`);
      (out as Promise<unknown>).then(
        () => after(e, "resolved", "undo", `${doneText(e)}: ${e.title}`),
        () => after(e, "open", "main", `Didn't work: ${e.title}`),
      );
    } else after(e, "resolved", "undo", `${doneText(e)}: ${e.title}`);
  };
  const undo = (e: RecapEvent) => {
    after(e, e.kind === "done" ? "undone" : "open", e.kind === "done" ? "redo" : "main", `Undone: ${e.title}`);
    onUndo?.(e);
  };
  const redo = (e: RecapEvent) => {
    after(e, "open", "undo", `Redone: ${e.title}`);
    onRedo?.(e);
  };

  // Counts – only of what the playhead has passed, so they count along with the replay
  const seen = (t: number) => t <= head + 0.0001;
  const passed = list.filter((x) => seen(x.t));
  const open = (k: RecapKind) => passed.filter((x) => x.e.kind === k && stateOf(x.e.id) !== "resolved").length;
  const count = {
    done: passed.filter((x) => (x.e.kind === "done" && stateOf(x.e.id) !== "undone") || stateOf(x.e.id) === "resolved").length,
    needs: open("needs"),
    failed: open("failed"),
  };

  const hotItem = hot ? list.find((x) => x.e.id === hot) : undefined;
  // Where every full hour falls on the chart
  const hours = useMemo(() => {
    const out: number[] = [];
    const d = new Date(start);
    d.setMinutes(0, 0, 0);
    for (d.setHours(d.getHours() + 1); d.getTime() < end; d.setHours(d.getHours() + 1)) out.push((d.getTime() - start) / total);
    return out;
  }, [start, end, total]);

  return (
    <section ref={root} onKeyDownCapture={() => (byKey.current = true)} onPointerDownCapture={() => (byKey.current = false)} className={["ui-rca", className].filter(Boolean).join(" ")} style={{ "--ui-rca-limit": limit } as CSSProperties} aria-label={title}>
      {/* React 19 hoists this into <head> once, no matter how many instances render */}
      <style href="ui-agent-recap" precedence="default">
        {css}
      </style>
      <p className="ui-rca__sr" aria-live="polite">
        {said}
      </p>

      {/* The white panel on the gray tray: heading, counts and the night */}
      <div className="ui-rca__panel">
      <header className="ui-rca__head">
        <div>
          <h2 className="ui-rca__title">{title}</h2>
          <p className="ui-rca__since">
            Since {time.format(start)}
            <span className="ui-rca__pill">{span(start, end)}</span>
          </p>
        </div>
        <ul className="ui-rca__counts" aria-label="Summary">
          {(["done", "needs", "failed"] as const).map((k) => (
            <li key={k} data-kind={k}>
              <KindIcon kind={k} />
              <b>{count[k]}</b> {k === "needs" ? "need you" : k}
            </li>
          ))}
        </ul>
      </header>

      {/* The night as a line chart: a peak per event, drawn from left to right as it replays */}
      <div
        className="ui-rca__chart"
        aria-hidden="true"
        onPointerMove={(ev) => {
          const r = ev.currentTarget.getBoundingClientRect();
          const x = Math.min(1, Math.max(0, (ev.clientX - r.left) / r.width));
          // Snap to an event close by – its dot lights up and says what it was
          const near = list.reduce<{ id: string; t: number } | null>((best, { e, t }) => (Math.abs(t - x) < 0.025 && (!best || Math.abs(t - x) < Math.abs(best.t - x)) ? { id: e.id, t } : best), null);
          setCursor(near ? near.t : x);
          setHot(near ? near.id : null);
        }}
        onPointerLeave={() => {
          setCursor(null);
          setHot(null);
        }}
      >
        <svg viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none">
          <defs>
            <linearGradient id={`${id}-fade`} x1="0" y1="0" x2="0" y2="1">
              <stop offset="0" stopColor="var(--ui-rca-area)" stopOpacity="1" />
              <stop offset="1" stopColor="var(--ui-rca-area)" stopOpacity="0" />
            </linearGradient>
            <clipPath id={`${id}-clip`}>
              <rect x="0" y="0" width={head * W} height={H} />
            </clipPath>
          </defs>
          {/* A quiet grid: three level lines and one line per hour */}
          <g className="ui-rca__grid">
            {[0.25, 0.5, 0.75].map((y) => (
              <line key={y} x1="0" x2={W} y1={y * H} y2={y * H} vectorEffect="non-scaling-stroke" />
            ))}
            {hours.map((x) => (
              <line key={x} x1={x * W} x2={x * W} y1="0" y2={H} vectorEffect="non-scaling-stroke" />
            ))}
          </g>
          <g clipPath={`url(#${id}-clip)`}>
            <path className="ui-rca__area" d={chart.area} fill={`url(#${id}-fade)`} />
            <path className="ui-rca__line" d={chart.line} vectorEffect="non-scaling-stroke" />
          </g>
        </svg>
        <span className="ui-rca__frame" />
        {/* Where the pointer is: a line through the whole chart */}
        {cursor !== null && <span className="ui-rca__cursor" style={{ left: `${cursor * 100}%` }} />}
        {list.map(({ e, t }, i) => (
          <span
            key={`${e.id}:${i}`}
            className="ui-rca__dot"
            data-kind={stateOf(e.id) === "resolved" ? "done" : e.kind}
            data-on={seen(t) || undefined}
            data-hot={hot === e.id || undefined}
            style={{ left: `${t * 100}%`, top: `${chart.yAt(t) * 100}%` }}
            onPointerEnter={() => setHot(e.id)}
            onPointerLeave={() => setHot(null)}
          />
        ))}
        {hotItem && (
          <span
            className="ui-rca__tip"
            style={{ left: `${hotItem.t * 100}%`, top: `${chart.yAt(hotItem.t) * 100}%` } as CSSProperties}
            data-edge={hotItem.t < 0.15 ? "start" : hotItem.t > 0.85 ? "end" : undefined}
          >
            {time.format(ms(hotItem.e.at))} · {hotItem.e.title}
          </span>
        )}
      </div>
      <div className="ui-rca__ends" aria-hidden="true">
        <span>{time.format(start)}</span>
        <span>{time.format(end)}</span>
      </div>
      </div>

      {/* The board */}
      {board && (
      <div className="ui-rca__board">
        {LANES.map(({ kind, label }) => {
          const all = list.filter((x) => x.e.kind === kind);
          const rows = all.slice(0, limit);
          // The count is of everything in the lane, also what's beyond the limit
          const left = all.filter((x) => !["resolved", "undone"].includes(stateOf(x.e.id))).length;
          return (
            <div key={kind} className="ui-rca__lane" data-kind={kind}>
              <h3 className="ui-rca__lane-head">
                <span>
                  <KindIcon kind={kind} />
                  {label}
                </span>
                <span className="ui-rca__lane-n" title={all.length > rows.length ? `Showing ${rows.length} of ${all.length}` : undefined}>
                  {left}
                </span>
              </h3>
              <ul className="ui-rca__cards">
                {rows.length === 0 && <li className="ui-rca__empty">{EMPTY[kind]}</li>}
                {rows.map(({ e, t }, i) => {
                  const s = stateOf(e.id);
                  return (
                    <li
                      key={`${e.id}:${i}`}
                      className="ui-rca__card"
                      data-card-id={e.id}
                      onFocus={() => setHot(e.id)}
                      onBlur={(ev) => !ev.currentTarget.contains(ev.relatedTarget as Node | null) && setHot(null)}
                      data-kind={kind}
                      data-state={s}
                      data-seen={seen(t) || undefined}
                      data-hot={hot === e.id || undefined}
                      onPointerEnter={() => setHot(e.id)}
                      onPointerLeave={() => setHot(null)}
                    >
                      <span className="ui-rca__card-top">
                        <span className="ui-rca__mark" aria-hidden="true">
                          {s === "resolved" ? <TickIcon /> : (e.logo ?? Array.from(e.title.trim())[0]?.toUpperCase())}
                        </span>
                        <span className="ui-rca__card-title" title={e.title}>
                          {e.title}
                        </span>
                      </span>
                      <span className="ui-rca__card-meta">
                        <span className="ui-rca__detail" title={e.detail}>
                          {e.detail}
                        </span>
                        {kind === "done" && e.count !== undefined && (
                          <span className="ui-rca__tag" title={e.count >= 10000 ? e.count.toLocaleString(locale) : undefined}>
                            {new Intl.NumberFormat(locale, e.count >= 10000 ? { notation: "compact", maximumFractionDigits: 1 } : {}).format(e.count)}
                          </span>
                        )}
                        <time className="ui-rca__time" dateTime={new Date(ms(e.at)).toISOString()}>
                          {time.format(ms(e.at))}
                        </time>
                      </span>
                      {/* Every card ends in the same line, so they're all the same height */}
                      {kind === "done" ? (
                        <span className="ui-rca__card-foot">
                          <span className="ui-rca__status">
                            <span className="ui-rca__state" data-off={s === "undone" || undefined}>
                              {s === "undone" ? "Undone" : "Done"}
                            </span>
                          </span>
                          <button
                            type="button"
                            className="ui-rca__btn"
                            data-focus={s === "undone" ? "redo" : "undo"}
                            aria-label={`${s === "undone" ? "Redo" : "Undo"}: ${e.title}`}
                            onClick={() => (s === "undone" ? redo(e) : undo(e))}
                          >
                            {s === "undone" ? "Redo" : "Undo"}
                          </button>
                        </span>
                      ) : (
                        <span className="ui-rca__card-foot">
                          {s === "resolved" ? (
                            <>
                              <span className="ui-rca__status">
                                <span className="ui-rca__state">{doneText(e)}</span>
                              </span>
                              <button type="button" className="ui-rca__btn" data-focus="undo" aria-label={`Undo: ${e.title}`} onClick={() => undo(e)}>
                                Undo
                              </button>
                            </>
                          ) : (
                            <>
                              <span className="ui-rca__status" data-working={s === "working" || undefined}>
                                {s === "working" ? (kind === "failed" ? "Retrying…" : "Working…") : ""}
                              </span>
                              {kind === "needs" && (
                                <button type="button" className="ui-rca__btn" disabled={s === "working"} aria-label={`Review: ${e.title}`} onClick={() => act(e, "review")}>
                                  Review
                                </button>
                              )}
                              <button
                                type="button"
                                className="ui-rca__btn ui-rca__btn--main"
                                data-focus="main"
                                disabled={s === "working"}
                                aria-label={`${actionOf(e)}: ${e.title}`}
                                onClick={() => act(e, "primary")}
                              >
                                {s === "working" && <span className="ui-rca__spin" aria-hidden="true" />}
                                <span className="ui-rca__btn-label">{actionOf(e)}</span>
                              </button>
                            </>
                          )}
                        </span>
                      )}
                    </li>
                  );
                })}
              </ul>
            </div>
          );
        })}
      </div>
      )}
    </section>
  );
}

/** Needs you: a person – failed: a warning triangle – done: a check in a circle */
function KindIcon({ kind }: { kind: RecapKind }) {
  return (
    <svg className="ui-rca__kind" data-kind={kind} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      {kind === "needs" && (
        <>
          <circle cx="8" cy="5.25" r="2.5" />
          <path d="M3.25 13.25c.6-2.35 2.45-3.75 4.75-3.75s4.15 1.4 4.75 3.75" />
        </>
      )}
      {kind === "failed" && (
        <>
          <path d="M7.13 2.75a1 1 0 0 1 1.74 0l5.2 9.25a1 1 0 0 1-.87 1.5H2.8a1 1 0 0 1-.87-1.5z" />
          <path d="M8 6.5v2.75M8 11.25v.01" />
        </>
      )}
      {kind === "done" && (
        <>
          <circle cx="8" cy="8" r="5.75" />
          <path d="m5.6 8.2 1.6 1.6 3.2-3.4" />
        </>
      )}
    </svg>
  );
}

function TickIcon() {
  return (
    <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="m4 8.25 2.75 2.75L12 5.5" />
    </svg>
  );
}

const css = /* css */ `
/* Colors, sizes and motion as variables – override them on .ui-rca */
.ui-rca {
  --ui-rca-tray: #f0f0f0;
  --ui-rca-card: #ffffff;
  --ui-rca-strong: #171717;
  --ui-rca-ink: #171717;
  --ui-rca-text: #6b6b6b;
  --ui-rca-muted: #8a8a8a;
  --ui-rca-faint: #b5b5b5;
  --ui-rca-line: #ececec;
  --ui-rca-soft: #f4f4f4;
  --ui-rca-grid: #f0f0f0;
  --ui-rca-stroke: #8a8a8a;
  --ui-rca-area: rgba(23, 23, 23, 0.06);
  --ui-rca-dot: #525252;
  --ui-rca-cursor: #d4d4d4;
  --ui-rca-needs: #4fb0fe;
  --ui-rca-failed: #b25e00;
  --ui-rca-ok: #1e8a4f;
  --ui-rca-ok-bg: #e6f6ed;
  --ui-rca-primary: #171717;
  --ui-rca-primary-hover: #2e2e2e;
  --ui-rca-primary-ink: #ffffff;
  --ui-rca-hover-ring: #dcdcdc;
  --ui-rca-tip: #171717;
  --ui-rca-tip-text: #fafafa;
  --ui-rca-card-h: 96px;
  --ui-rca-focus: rgba(0, 96, 226, 0.7);
  --ui-rca-ring: 0 0 0 1px var(--ui-rca-line), 0 1px 2px rgba(0, 0, 0, 0.04);
  --ui-rca-ease: cubic-bezier(0.22, 1, 0.36, 1);
  box-sizing: border-box;
  width: 100%;
  min-width: 0;
  padding: 4px;
  border-radius: 20px;
  background: var(--ui-rca-tray);
  container: ui-rca / inline-size;
  font-family: "Inter", ui-sans-serif, system-ui, -apple-system, "Segoe UI", Roboto, sans-serif;
  font-size: 14px;
  line-height: 20px;
  letter-spacing: -0.006em;
  color: var(--ui-rca-text);
  -webkit-font-smoothing: antialiased;
  /* The dots on the chart: what needs you in orange, what failed in red – the same small dots as the rest, just in color */
  --ui-rca-dot-needs: #e6730e;
  --ui-rca-dot-failed: var(--ui-rca-failed);
}
.ui-rca *, .ui-rca *::before, .ui-rca *::after { box-sizing: border-box; }
/* Resets without weight, so the component's own spacing always wins */
:where(.ui-rca) :where(h2, h3, p, ul) { margin: 0; padding: 0; list-style: none; }
:where(.ui-rca) button { margin: 0; padding: 0; border: 0; background: none; font: inherit; color: inherit; letter-spacing: inherit; cursor: pointer; }
.ui-rca button:focus-visible { outline: 2px solid var(--ui-rca-focus); outline-offset: 2px; }

/* ----- The white panel: head and chart ----- */
.ui-rca__panel { padding: 16px 16px 12px; border-radius: 16px; background: var(--ui-rca-card); box-shadow: var(--ui-rca-ring); }
.ui-rca__head { display: flex; flex-wrap: wrap; align-items: flex-start; justify-content: space-between; gap: 8px 16px; }
.ui-rca__title { font-size: 15px; font-weight: 600; line-height: 22px; color: var(--ui-rca-strong); }
.ui-rca__since { display: flex; align-items: center; gap: 6px; margin-top: 2px; font-size: 12.5px; line-height: 18px; color: var(--ui-rca-muted); font-variant-numeric: tabular-nums; }
.ui-rca__pill { padding: 0 7px; border-radius: 6px; background: var(--ui-rca-soft); font-size: 12px; font-weight: 500; line-height: 20px; color: var(--ui-rca-text); }
.ui-rca__counts { display: flex; flex-wrap: wrap; gap: 4px 14px; min-width: 0; padding-top: 3px; font-size: 12.5px; line-height: 16px; color: var(--ui-rca-muted); white-space: nowrap; }
.ui-rca__counts li { display: inline-flex; align-items: center; gap: 5px; }
.ui-rca__counts b { font-weight: 600; color: var(--ui-rca-ink); font-variant-numeric: tabular-nums; }
.ui-rca__kind { flex: none; width: 15px; height: 15px; color: var(--ui-rca-muted); }

/* ----- The chart ----- */
.ui-rca__chart { position: relative; height: 96px; margin-top: 14px; cursor: crosshair; }
.ui-rca__chart svg { display: block; width: 100%; height: 100%; overflow: hidden; }
.ui-rca__grid line { stroke: var(--ui-rca-grid); stroke-width: 1; }
.ui-rca__line { fill: none; stroke: var(--ui-rca-stroke); stroke-width: 1.5; stroke-linejoin: round; }
.ui-rca__cursor { position: absolute; top: 0; bottom: 0; width: 1px; margin-left: -0.5px; background: var(--ui-rca-cursor); pointer-events: none; }
.ui-rca__frame { position: absolute; inset: 0; border-top: 1px solid var(--ui-rca-grid); border-bottom: 1px solid var(--ui-rca-grid); pointer-events: none; }
.ui-rca__dot { position: absolute; width: 6px; height: 6px; border-radius: 50%; background: var(--ui-rca-dot); box-shadow: 0 0 0 2px var(--ui-rca-card); transform: translate(-50%, -50%) scale(0); transition: transform 360ms var(--ui-rca-ease); }
.ui-rca__dot[data-on] { transform: translate(-50%, -50%) scale(1); }
/* A dot that arrives later – a live clock, new events – pops in too */
@starting-style { .ui-rca__dot[data-on] { transform: translate(-50%, -50%) scale(0); } }
.ui-rca__dot[data-hot] { transform: translate(-50%, -50%) scale(1.5); }
.ui-rca__dot::after { content: ""; position: absolute; inset: -6px; border-radius: 50%; }
.ui-rca__dot[data-kind="needs"] { background: var(--ui-rca-dot-needs); }
.ui-rca__dot[data-kind="failed"] { background: var(--ui-rca-dot-failed); }
.ui-rca__tip { position: absolute; z-index: 2; max-width: 280px; overflow: hidden; margin-top: -12px; padding: 4px 9px; border-radius: 8px; background: var(--ui-rca-tip); font-size: 12px; line-height: 16px; color: var(--ui-rca-tip-text); white-space: nowrap; text-overflow: ellipsis; transform: translate(-50%, -100%); pointer-events: none; animation: ui-rca-pop 140ms ease both; }
.ui-rca__tip[data-edge="start"] { transform: translate(-12px, -100%); }
.ui-rca__tip[data-edge="end"] { transform: translate(calc(-100% + 12px), -100%); }
.ui-rca__ends { display: flex; justify-content: space-between; margin-top: 4px; font-size: 11px; line-height: 14px; color: var(--ui-rca-faint); font-variant-numeric: tabular-nums; }

/* ----- The board, right on the gray tray ----- */
.ui-rca__board { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 4px; align-items: stretch; margin-top: 4px; }
.ui-rca__lane { min-width: 0; }
/* The icon sits right above the logos of the cards, the count above their right edge */
.ui-rca__lane-head { display: flex; align-items: center; justify-content: space-between; height: 38px; padding: 0 12px 0 10px; font-size: 13px; font-weight: 500; line-height: 18px; color: var(--ui-rca-text); }
.ui-rca__lane-head > span:first-child { display: inline-flex; align-items: center; gap: 8px; }
.ui-rca__lane-head .ui-rca__kind { width: 20px; }
.ui-rca__lane-n { display: grid; place-items: center; min-width: 22px; height: 20px; padding: 0 6px; border-radius: 999px; background: rgba(0, 0, 0, 0.06); font-size: 11.5px; font-weight: 500; color: var(--ui-rca-text); font-variant-numeric: tabular-nums; }
/* Every lane keeps room for limit cards, however many it has */
.ui-rca__cards { display: grid; grid-auto-rows: var(--ui-rca-card-h); align-content: start; gap: 4px; min-height: calc(var(--ui-rca-limit) * var(--ui-rca-card-h) + (var(--ui-rca-limit) - 1) * 4px); }

/* A card keeps its height in every state – acting on it swaps its last line in place */
.ui-rca__card { display: grid; align-content: start; gap: 2px; min-width: 0; padding: 10px 12px 10px 10px; border-radius: 14px; background: var(--ui-rca-card); box-shadow: var(--ui-rca-ring); opacity: 0; filter: blur(2px); transform: translateY(4px); transition: opacity 320ms ease, filter 320ms ease, transform 420ms var(--ui-rca-ease), box-shadow 160ms ease; }
.ui-rca__card[data-seen] { opacity: 1; filter: none; transform: none; }
.ui-rca__card[data-hot] { box-shadow: 0 0 0 1px var(--ui-rca-hover-ring), 0 2px 6px rgba(0, 0, 0, 0.05); }
.ui-rca__card-top { display: flex; align-items: center; gap: 8px; min-width: 0; height: 22px; }
.ui-rca__mark { display: grid; flex: none; place-items: center; width: 20px; height: 20px; overflow: hidden; border-radius: 6px; background: var(--ui-rca-card); box-shadow: inset 0 0 0 1px var(--ui-rca-line); font-size: 10.5px; font-weight: 600; color: var(--ui-rca-ink); transition: background-color 200ms ease, color 200ms ease; }
.ui-rca__mark > svg { width: 12px; height: 12px; }
.ui-rca__card[data-state="resolved"] .ui-rca__mark { background: var(--ui-rca-ok-bg); box-shadow: none; color: var(--ui-rca-ok); }
.ui-rca__card-title { flex: 1; min-width: 0; overflow: hidden; font-size: 13.5px; font-weight: 500; color: var(--ui-rca-ink); white-space: nowrap; text-overflow: ellipsis; }
.ui-rca__card:is([data-state="resolved"], [data-state="undone"]) .ui-rca__card-title { color: var(--ui-rca-muted); }
.ui-rca__card-meta { display: flex; align-items: center; gap: 8px; min-width: 0; height: 18px; padding-left: 28px; }
.ui-rca__detail { flex: 1; min-width: 0; overflow: hidden; font-size: 12.5px; line-height: 16px; color: var(--ui-rca-muted); white-space: nowrap; text-overflow: ellipsis; }
.ui-rca__card[data-kind="failed"][data-state="open"] .ui-rca__detail { color: var(--ui-rca-failed); }
.ui-rca__tag { flex: none; padding: 0 6px; border-radius: 999px; background: var(--ui-rca-soft); font-size: 11px; font-weight: 500; line-height: 18px; color: var(--ui-rca-text); font-variant-numeric: tabular-nums; }
.ui-rca__time { flex: none; font-size: 11.5px; color: var(--ui-rca-faint); white-space: nowrap; font-variant-numeric: tabular-nums; }
.ui-rca__card-foot { display: flex; align-items: center; justify-content: flex-end; gap: 4px; height: 28px; margin-top: 6px; }
.ui-rca__status { display: flex; flex: 1; min-width: 0; overflow: hidden; font-size: 12.5px; color: var(--ui-rca-muted); white-space: nowrap; text-overflow: ellipsis; }
/* Done, Fixed, Approved … as a green pill – Undone as a gray one */
.ui-rca__state { padding: 0 8px; border-radius: 999px; background: var(--ui-rca-ok-bg); font-size: 12px; font-weight: 500; line-height: 22px; color: var(--ui-rca-ok); }
.ui-rca__state[data-off] { background: var(--ui-rca-soft); color: var(--ui-rca-text); }
/* Review and Undo are quiet text buttons, the main action is dark */
.ui-rca__btn { display: inline-flex; align-items: center; gap: 6px; height: 28px; padding: 0 10px; border-radius: 8px; font-size: 12.5px; font-weight: 500; color: var(--ui-rca-text); white-space: nowrap; transition: background-color 160ms ease, color 160ms ease, transform 160ms var(--ui-rca-ease), opacity 160ms ease; }
.ui-rca__btn:hover:not(:disabled) { background: var(--ui-rca-soft); color: var(--ui-rca-ink); }
.ui-rca__btn--main { background: var(--ui-rca-primary); color: var(--ui-rca-primary-ink); box-shadow: 0 1px 2px rgba(0, 0, 0, 0.12); }
.ui-rca__btn--main:hover:not(:disabled) { background: var(--ui-rca-primary-hover); color: var(--ui-rca-primary-ink); }
.ui-rca__btn:active:not(:disabled) { transform: scale(0.97); }
.ui-rca__btn:disabled { opacity: 0.7; cursor: default; }
.ui-rca__spin { width: 11px; height: 11px; border: 1.5px solid currentColor; border-right-color: transparent; border-radius: 50%; animation: ui-rca-spin 700ms linear infinite; }

/* For screen readers only */
.ui-rca__sr { position: absolute; width: 1px; height: 1px; margin: -1px; padding: 0; overflow: hidden; clip: rect(0 0 0 0); white-space: nowrap; border: 0; }
/* A lane with nothing in it keeps its room and says so */
.ui-rca__cards { position: relative; }
.ui-rca__empty { position: absolute; inset: 0; display: grid; place-items: center; font-size: 12px; color: var(--ui-rca-faint); }
/* Long titles and labels end in … inside the card, never past it */
.ui-rca__card { grid-template-columns: minmax(0, 1fr); }
.ui-rca__btn { flex: none; }
.ui-rca__btn--main { flex: 0 1 auto; min-width: 0; max-width: 70%; }
.ui-rca__btn-label { overflow: hidden; text-overflow: ellipsis; }
.ui-rca button:focus-visible { outline: 2px solid var(--ui-rca-focus); outline-offset: 2px; }

@keyframes ui-rca-pop { from { opacity: 0; } }
@keyframes ui-rca-spin { to { transform: rotate(360deg); } }

/* Narrow: the three lanes stack */
@container ui-rca (max-width: 640px) {
  .ui-rca__board { grid-template-columns: minmax(0, 1fr); }
}

@media (prefers-reduced-motion: reduce) {
  .ui-rca *, .ui-rca *::before, .ui-rca *::after { animation: none !important; transition: none !important; }
}

/* Dark mode: switches when an ancestor (usually <html>) has the class dark or data-theme="dark" */
:where(.dark, [data-theme="dark"]) .ui-rca {
  --ui-rca-tray: #141416;
  --ui-rca-card: #1f1f22;
  --ui-rca-strong: #fafafa;
  --ui-rca-ink: #ededed;
  --ui-rca-text: #a1a1aa;
  --ui-rca-muted: #8a8a93;
  --ui-rca-faint: #5a5a62;
  --ui-rca-line: #2c2c31;
  --ui-rca-soft: #2a2a2e;
  --ui-rca-grid: #2a2a2e;
  --ui-rca-stroke: #8a8a93;
  --ui-rca-area: rgba(255, 255, 255, 0.07);
  --ui-rca-dot: #d4d4d8;
  --ui-rca-cursor: #45454c;
  --ui-rca-needs: #4fb0fe;
  --ui-rca-failed: #f2a15c;
  --ui-rca-ok: #5fc88a;
  --ui-rca-ok-bg: rgba(125, 207, 159, 0.14);
  --ui-rca-primary: #fafafa;
  --ui-rca-primary-hover: #e4e4e7;
  --ui-rca-primary-ink: #111113;
  --ui-rca-hover-ring: #3a3a40;
  --ui-rca-focus: rgba(77, 141, 255, 0.8);
  --ui-rca-tip: #fafafa;
  --ui-rca-tip-text: #111113;
  --ui-rca-ring: 0 0 0 1px var(--ui-rca-line), 0 1px 2px rgba(0, 0, 0, 0.3);
  /* The dots on the chart: what needs you in orange, what failed in red – the same small dots as the rest, just in color */
  --ui-rca-dot-needs: #f2a15c;
  --ui-rca-dot-failed: var(--ui-rca-failed);
}
:where(.dark, [data-theme="dark"]) .ui-rca__lane-n { background: rgba(255, 255, 255, 0.08); }
`;
