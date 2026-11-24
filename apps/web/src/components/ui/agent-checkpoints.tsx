"use client";

/*
 * affectUI Pro – licensed under https://www.affectui.com/license, not under this project's open-source license. Don't copy it out of this project.
 */
import { useEffect, useId, useLayoutEffect, useRef, useState, type CSSProperties, type KeyboardEvent, type ReactNode } from "react";

/*
 * Agent Checkpoints – an agent's run as a line of checkpoints, like git for agents, in a single self-contained file.
 *   · every checkpoint is a row on a rail: the tool it worked with, what it had done by then, when, and how many files it touched
 *   · rewind to any checkpoint – the agent picks up from there on a new branch that draws itself out of that
 *     checkpoint, while the attempt it left fades back but stays, so nothing is lost
 *   · the checkpoint the agent stands on is the blue one; while it works, its title shimmers
 *   · each new branch is numbered – "Attempt 2", "Attempt 3" – and the bar on top counts checkpoints, attempts and cost
 * The styles are injected below, so no extra files are needed.
 */

export type CheckpointStatus = "running" | "done" | "failed" | "stopped";

export type Checkpoint = {
  id: string;
  /** What the agent had done by this point, in a few words – e.g. "Built the pricing table" */
  title: string;
  /** A small mark before the title – e.g. the logo of the tool it worked with */
  icon?: ReactNode;
  /** The checkpoint this one follows – leave out for the first. A checkpoint whose parent already has a later one starts a new branch */
  parent?: string;
  /** "running" while the agent still works toward it – defaults to "done" */
  status?: CheckpointStatus;
  /** When it was taken, in ms from the start of the run */
  at?: number;
  /** How many files changed since the checkpoint before */
  files?: number;
  /** What getting here cost */
  cost?: number;
};

export type AgentCheckpointsProps = {
  checkpoints: Checkpoint[];
  /** The checkpoint the agent stands on – defaults to the last one */
  head?: string;
  /** Rewind to a checkpoint – start a new attempt from it in your data. Without it, the rows have no Rewind button */
  onRewind?: (checkpoint: Checkpoint) => void;
  /** What the run is for – e.g. "Ship the pricing page" */
  task?: string;
  /** Formats a time – defaults to 0:42 / 1:05 */
  formatTime?: (ms: number) => string;
  /** Formats a cost – defaults to dollars */
  formatCost?: (amount: number) => string;
  title?: string;
  className?: string;
};

/* ---------- Helpers ---------- */

/** Every row is this tall, and the lanes of the rail this far apart */
const ROW = 32;
const LANE = 14;
/** Room above the first checkpoint and under the last, inside the white card */
const PAD = 8;
/** Where the first lane sits, from the card's left edge */
const RAIL = 22;

const pad2 = (n: number) => String(n).padStart(2, "0");
/** Seconds as 0:42 / 1:05 – an hour and more as 1:04:05 */
const clock = (ms: number) => {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s >= 3600) return `${Math.floor(s / 3600)}:${pad2(Math.floor((s % 3600) / 60))}:${pad2(s % 60)}`;
  return `${Math.floor(s / 60)}:${pad2(s % 60)}`;
};
const usd = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD", minimumFractionDigits: 2, maximumFractionDigits: 2 });
/** $1,234.50 – and <$0.01 for a cost that's there but rounds to nothing */
const dollars = (n: number) => (n !== 0 && Math.abs(n) < 0.005 ? `${n < 0 ? "-" : ""}<$0.01` : usd.format(n));
/** A number from the outside: NaN and Infinity count as not given */
const num = (n: number | undefined) => (typeof n === "number" && Number.isFinite(n) ? n : undefined);
const plural = (n: number, one: string) => `${n} ${one}${n === 1 ? "" : "s"}`;

type Placed = {
  cp: Checkpoint;
  row: number;
  lane: number;
  /** The row of its parent – undefined for a first checkpoint */
  from?: number;
  /** The parent's lane */
  fromLane?: number;
  /** The first checkpoint of a new attempt: its number */
  attempt?: number;
};

/**
 * Lanes for the rail, like git's graph: a checkpoint continues its parent's lane, unless the parent already has a
 * later one – then it starts a new attempt on the first lane that's free between the two rows
 */
function layout(checkpoints: Checkpoint[]): Placed[] {
  const rowOf = new Map<string, number>();
  checkpoints.forEach((c, i) => {
    if (!rowOf.has(c.id)) rowOf.set(c.id, i);
  });
  const lastOn: number[] = [];
  const taken = new Set<string>();
  const placed: Placed[] = [];
  let attempts = 1;
  const free = (from: number) => {
    let lane = 0;
    while ((lastOn[lane] ?? -1) >= from) lane++;
    return lane;
  };
  checkpoints.forEach((cp, row) => {
    const from = cp.parent !== undefined ? rowOf.get(cp.parent) : undefined;
    // A parent that comes later (or is itself) can't be drawn – that checkpoint starts fresh
    const parent = from !== undefined && from < row ? placed[from] : undefined;
    let lane: number;
    let attempt: number | undefined;
    if (parent && !taken.has(parent.cp.id) && lastOn[parent.lane] === parent.row) lane = parent.lane;
    else {
      lane = free(parent ? parent.row : row);
      if (row > 0) attempt = ++attempts;
    }
    if (parent) taken.add(parent.cp.id);
    lastOn[lane] = row;
    placed.push({ cp, row, lane, from: parent?.row, fromLane: parent?.lane, attempt });
  });
  return placed;
}

const x = (lane: number) => RAIL + lane * LANE;
const y = (row: number) => row * ROW + ROW / 2;
/** From a parent to its checkpoint: straight down its lane – or, for a new attempt, out sideways right under the parent */
const path = (p: Placed) => {
  const x0 = x(p.fromLane!);
  const y0 = y(p.from!);
  const x1 = x(p.lane);
  const y1 = y(p.row);
  if (x0 === x1) return `M${x0} ${y0}V${y1}`;
  const bend = y0 + ROW * 0.85;
  return `M${x0} ${y0}C${x0} ${y0 + ROW * 0.5} ${x1} ${bend - ROW * 0.45} ${x1} ${bend}V${y1}`;
};

/* ---------- Icons ---------- */

/* The checkpoint mark, Rewind and the folder before the file count: drawn for affectUI */
const CheckpointMark = () => (
  <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">
    <path d="M5 2.5v11" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" opacity="0.45" />
    <path d="M5 8c0 2 1.6 2.6 3.2 2.6H9" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" opacity="0.45" />
    <circle cx="5" cy="5" r="2.25" fill="currentColor" />
    <circle cx="11.25" cy="10.6" r="2.25" fill="currentColor" />
  </svg>
);
/** Two grays: the folder's back with its tab, and the lighter front leaning over it */
const FolderIcon = () => (
  <svg width="12" height="12" viewBox="0 0 12 12" fill="none" aria-hidden="true">
    <path d="M1.4 3.1c0-.72.58-1.3 1.3-1.3h1.72c.38 0 .73.19.94.5l.6.9h3.34c.72 0 1.3.58 1.3 1.3V6H1.4Z" fill="currentColor" />
    <path d="M1 6.95C.86 6.3 1.36 5.7 2.02 5.7h7.96c.66 0 1.16.6 1.02 1.25l-.5 2.4a1.3 1.3 0 0 1-1.27 1.05H2.77A1.3 1.3 0 0 1 1.5 9.35Z" fill="currentColor" opacity="0.45" />
  </svg>
);
const RewindIcon = () => (
  <svg width="12" height="12" viewBox="0 0 12 12" fill="none" aria-hidden="true">
    <path d="M2.6 3.6A4 4 0 1 1 2 6.4" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
    <path d="M2.2 1.6v2.4h2.4" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" />
  </svg>
);

/* ---------- Component ---------- */

export function AgentCheckpoints({
  checkpoints: given,
  head: givenHead,
  onRewind,
  task,
  formatTime = clock,
  formatCost = dollars,
  title = "Checkpoints",
  className,
}: AgentCheckpointsProps) {
  const label = useId();
  const clip = `ui-ack-${label.replace(/[^a-zA-Z0-9_-]/g, "")}`;
  const listRef = useRef<HTMLOListElement>(null);
  const [stop, setStop] = useState<string | null>(null);

  const checkpoints = given.map((c) => ({ ...c, at: num(c.at), files: num(c.files), cost: num(c.cost) }));
  const placed = layout(checkpoints);
  const byId = new Map(placed.map((p) => [p.cp.id, p]));
  const head = (givenHead !== undefined && byId.get(givenHead)) || placed[placed.length - 1];

  // The way to the checkpoint the agent stands on – everything off it is an attempt it left
  const live = new Set<number>();
  for (let p: Placed | undefined = head; p; p = p.from !== undefined ? placed[p.from] : undefined) live.add(p.row);

  const lanes = Math.max(1, ...placed.map((p) => p.lane + 1));
  const attempts = 1 + placed.filter((p) => p.attempt).length;
  const hasCost = checkpoints.some((c) => c.cost !== undefined);
  const spent = checkpoints.reduce((n, c) => n + (c.cost ?? 0), 0);

  // One tab stop for the list: the row that had focus last, else the agent's checkpoint
  const current = stop !== null && byId.has(stop) ? stop : head?.cp.id;

  // How tall the list may get before it scrolls – until then it only grows, with no scrollbar and nothing to scroll
  const [max, setMax] = useState(Infinity);
  useLayoutEffect(() => {
    const list = listRef.current;
    if (list) setMax(parseFloat(getComputedStyle(list).maxHeight) || Infinity);
  }, [placed.length > 0]); // eslint-disable-line react-hooks/exhaustive-deps
  const full = placed.length * ROW + PAD;
  const scrolls = full > max;

  // Keep the agent's checkpoint in view once the list scrolls – measured against the height the list is growing to, not
  // the one it has mid-transition, and inside the list, without scrolling the page
  useEffect(() => {
    const list = listRef.current;
    if (!list || !head || !scrolls) return;
    const view = Math.min(full, max);
    const top = head.row * ROW;
    if (top < list.scrollTop) list.scrollTo({ top, behavior: "smooth" });
    else if (top + ROW > list.scrollTop + view - PAD) list.scrollTo({ top: top + ROW - view + PAD, behavior: "smooth" });
  }, [head?.cp.id, placed.length, scrolls]); // eslint-disable-line react-hooks/exhaustive-deps

  const move = (e: KeyboardEvent<HTMLOListElement>) => {
    const at = placed.findIndex((p) => p.cp.id === current);
    const to = e.key === "ArrowDown" ? at + 1 : e.key === "ArrowUp" ? at - 1 : e.key === "Home" ? 0 : e.key === "End" ? placed.length - 1 : -1;
    if (to < 0 || to >= placed.length || (e.key !== "Home" && e.key !== "End" && at < 0)) return;
    e.preventDefault();
    setStop(placed[to].cp.id);
    listRef.current?.querySelectorAll<HTMLElement>(".ui-ack__row")[to]?.focus();
  };

  const rewind = (p: Placed) => {
    if (onRewind && p !== head) onRewind(p.cp);
  };

  return (
    <div className={["ui-ack", className].filter(Boolean).join(" ")} style={{ "--ui-ack-gutter": `${RAIL + (lanes - 1) * LANE + 16}px` } as CSSProperties}>
      <style href="ui-agent-checkpoints" precedence="default">
        {css}
      </style>

      <header className="ui-ack__head">
        <span className="ui-ack__mark">
          <CheckpointMark />
        </span>
        <span className="ui-ack__title" id={label} dir="auto" title={title}>
          {title}
        </span>
        {task && (
          <span className="ui-ack__task" dir="auto" title={task}>
            {task}
          </span>
        )}
        <span className="ui-ack__sum" aria-live="polite">
          {plural(placed.length, "checkpoint")}
          {attempts > 1 && <> · {plural(attempts, "attempt")}</>}
          {hasCost && <> · {formatCost(spent)}</>}
        </span>
      </header>

      {placed.length === 0 ? (
        <p className="ui-ack__empty">No checkpoints yet</p>
      ) : (
        <ol
          ref={listRef}
          className="ui-ack__list"
          style={{ "--ui-ack-rows": placed.length } as CSSProperties}
          data-scrolls={scrolls ? "" : undefined}
          aria-labelledby={label}
          onKeyDown={move}
        >
          {/* The rail behind the rows: a lane per attempt, the lines between checkpoints and their dots */}
          <svg className="ui-ack__rail" width={RAIL + lanes * LANE} height={placed.length * ROW} aria-hidden="true">
            {/* The glint: soft at both edges, brightest in the middle */}
            <defs>
              <linearGradient id={`${clip}-glint`} x1="0" x2="1" y1="0" y2="0">
                <stop offset="0" stopColor="#fff" stopOpacity="0" />
                <stop offset="0.5" stopColor="#fff" stopOpacity="0.55" />
                <stop offset="1" stopColor="#fff" stopOpacity="0" />
              </linearGradient>
            </defs>
            {placed.map(
              (p) =>
                p.from !== undefined && (
                  <path
                    key={`${p.cp.id}:line`}
                    className="ui-ack__line"
                    d={path(p)}
                    pathLength={1}
                    data-live={live.has(p.row) ? "" : undefined}
                    data-fork={p.lane !== p.fromLane ? "" : undefined}
                  />
                ),
            )}
            {placed.map((p) => (
              <g
                key={`${p.cp.id}:dot`}
                className="ui-ack__dot"
                data-live={live.has(p.row) ? "" : undefined}
                data-head={p === head ? "" : undefined}
                data-status={p.cp.status ?? "done"}
              >
                <circle cx={x(p.lane)} cy={y(p.row)} r={p === head ? 4.5 : 3.5} />
                {/* A new checkpoint: one short glint runs over its dot */}
                {p === head && (
                  <>
                    <clipPath id={`${clip}-${p.row}`}>
                      <circle cx={x(p.lane)} cy={y(p.row)} r={4.5} />
                    </clipPath>
                    <g clipPath={`url(#${clip}-${p.row})`}>
                      <rect className="ui-ack__glint" x={x(p.lane) - 4} y={y(p.row) - 8} width={8} height={16} fill={`url(#${clip}-glint)`} />
                    </g>
                  </>
                )}
              </g>
            ))}
          </svg>

          {placed.map((p) => {
            const status = p.cp.status ?? "done";
            const isHead = p === head;
            const canRewind = !!onRewind && !isHead;
            return (
              <li
                key={p.cp.id}
                className="ui-ack__row"
                tabIndex={current === p.cp.id ? 0 : -1}
                data-live={live.has(p.row) ? "" : undefined}
                data-head={isHead ? "" : undefined}
                data-status={status}
                aria-current={isHead ? "step" : undefined}
                aria-label={`${p.cp.title}${p.attempt ? `, attempt ${p.attempt}` : ""}${status !== "done" ? `, ${status}` : ""}${isHead ? ", current" : live.has(p.row) ? "" : ", left behind"}${canRewind ? " – press Enter to rewind here" : ""}`}
                onFocus={() => setStop(p.cp.id)}
                onKeyDown={(e) => {
                  if ((e.key === "Enter" || e.key === " ") && e.target === e.currentTarget) {
                    e.preventDefault();
                    rewind(p);
                  }
                }}
              >
                {p.cp.icon && <span className="ui-ack__icon">{p.cp.icon}</span>}
                <span className="ui-ack__name" dir="auto" title={p.cp.title}>
                  {p.cp.title}
                </span>
                {p.attempt && <span className="ui-ack__attempt">Attempt {p.attempt}</span>}
                {status === "failed" && <span className="ui-ack__badge">Failed</span>}
                <span className="ui-ack__meta" aria-hidden="true">
                  {status === "stopped" && <span className="ui-ack__stopped">Stopped</span>}
                  {p.cp.files !== undefined && p.cp.files > 0 && (
                    <span className="ui-ack__files">
                      <FolderIcon />
                      {plural(p.cp.files, "file")}
                    </span>
                  )}
                  {p.cp.at !== undefined && <span className="ui-ack__time">{formatTime(p.cp.at)}</span>}
                </span>
                {canRewind && (
                  // A pointer shortcut – from the keyboard, Enter on the row does the same
                  <button type="button" className="ui-ack__rewind" tabIndex={-1} aria-hidden="true" onClick={() => rewind(p)}>
                    <RewindIcon />
                    Rewind
                  </button>
                )}
              </li>
            );
          })}
        </ol>
      )}
    </div>
  );
}

const css = /* css */ `
/* Colors, sizes and motion as variables – override them on .ui-ack */
.ui-ack {
  --ui-ack-tray: var(--aui-subtle, #f0f0f0);
  --ui-ack-card: #ffffff;
  --ui-ack-strong: var(--aui-ink, #171717);
  --ui-ack-ink: var(--aui-ink, #171717);
  --ui-ack-text: var(--aui-muted, #6b6b6b);
  --ui-ack-muted: var(--aui-muted, #8a8a8a);
  --ui-ack-faint: var(--aui-placeholder, #b8b8b8);
  --ui-ack-line: var(--aui-border, #ececec);
  --ui-ack-hover: var(--aui-subtle, rgba(0, 0, 0, 0.03));
  --ui-ack-chip: var(--aui-subtle, #f5f5f5);
  --ui-ack-accent: var(--aui-blue, #4fb0fe);
  /* The rail: the way to the current checkpoint in light blue, the checkpoint the agent stands on in full blue, attempts left behind in gray */
  --ui-ack-link: #83c7fe;
  --ui-ack-rail: #d6d6d6;
  --ui-ack-dot: #83c7fe;
  --ui-ack-head: var(--aui-blue, #4fb0fe);
  --ui-ack-failed-bg: #fdecea;
  --ui-ack-failed-ink: var(--aui-danger, #c4320a);
  --ui-ack-focus: var(--aui-focus, rgba(0, 96, 226, 0.7));
  /* How far an attempt left behind fades */
  --ui-ack-dim: 0.5;
  --ui-ack-edge: 0 0 0 1px var(--ui-ack-line), 0 1px 2px rgba(0, 0, 0, 0.04);
  --ui-ack-row: ${ROW}px;
  --ui-ack-max: 456px;
  --ui-ack-ease: cubic-bezier(0.32, 0.72, 0.24, 1);
  position: relative;
  box-sizing: border-box;
  width: 100%;
  padding: 4px;
  border-radius: var(--aui-radius-lg, 16px);
  background: var(--ui-ack-tray);
  container: ui-ack / inline-size;
  font-family: var(--aui-font, "Inter", ui-sans-serif, system-ui, -apple-system, "Segoe UI", Roboto, sans-serif);
  font-size: 14px;
  line-height: 20px;
  letter-spacing: -0.006em;
  color: var(--ui-ack-text);
  text-align: left;
  -webkit-font-smoothing: antialiased;
}
.ui-ack *, .ui-ack *::before, .ui-ack *::after { box-sizing: border-box; }
.ui-ack svg { display: block; flex: none; }

/* ----- The bar on the tray: what the run is for, and how many checkpoints and attempts it took ----- */
.ui-ack__head { display: flex; align-items: center; gap: 8px; min-width: 0; padding: 8px 10px 10px; }
.ui-ack__mark { display: grid; flex: none; place-items: center; width: 16px; color: var(--ui-ack-accent); }
.ui-ack__title { flex: 0 1 auto; min-width: 0; overflow: hidden; font-weight: 600; color: var(--ui-ack-strong); white-space: nowrap; text-overflow: ellipsis; }
.ui-ack__task { flex: 1 1 0; min-width: 0; overflow: hidden; color: var(--ui-ack-muted); white-space: nowrap; text-overflow: ellipsis; }
.ui-ack__sum { flex: none; margin-left: auto; font-size: 12.5px; line-height: 18px; color: var(--ui-ack-muted); font-variant-numeric: tabular-nums; white-space: nowrap; }

.ui-ack__empty { margin: 0; padding: 28px 16px; border-radius: calc(var(--aui-radius-lg, 16px) - 4px); background: var(--aui-surface, var(--ui-ack-card)); box-shadow: var(--aui-shadow-card, var(--ui-ack-edge)); font-size: 12.5px; text-align: center; color: var(--ui-ack-muted); }

/* ----- The white card on the tray: the rows, with the rail behind them ----- */
.ui-ack__list {
  position: relative;
  /* The card grows smoothly with every new checkpoint – every row has the same height, so the list knows its own */
  height: calc(var(--ui-ack-rows) * var(--ui-ack-row) + ${PAD}px);
  max-height: var(--ui-ack-max);
  transition: height 220ms var(--ui-ack-ease);
  margin: 0;
  /* Room above the first checkpoint and under the last */
  padding: ${PAD / 2}px 0;
  border-radius: calc(var(--aui-radius-lg, 16px) - 4px);
  background: var(--aui-surface, var(--ui-ack-card));
  box-shadow: var(--aui-shadow-card, var(--ui-ack-edge));
  overflow: hidden;
  overscroll-behavior: contain;
  list-style: none;
  scrollbar-width: thin;
}
.ui-ack__list[data-scrolls] { overflow-y: auto; }
.ui-ack__list:focus { outline: none; }
.ui-ack__rail { position: absolute; top: ${PAD / 2}px; left: 0; overflow: visible; pointer-events: none; }

/* Lines draw themselves out when a checkpoint arrives – a new attempt bends out of the checkpoint it starts from */
.ui-ack__line {
  fill: none;
  stroke: var(--ui-ack-rail);
  stroke-width: 1.5;
  stroke-linecap: round;
  stroke-dasharray: 1;
  stroke-dashoffset: 0;
  transition: stroke 200ms ease;
  animation: ui-ack-draw 220ms var(--ui-ack-ease) both;
}
.ui-ack__line[data-live] { stroke: var(--ui-ack-link); }
.ui-ack__line[data-fork] { animation-duration: 380ms; }

.ui-ack__dot circle { fill: var(--aui-surface, var(--ui-ack-card)); stroke: var(--ui-ack-rail); stroke-width: 1.5; transition: fill 200ms ease, stroke 200ms ease; }
.ui-ack__dot[data-live] circle { fill: var(--ui-ack-dot); stroke: var(--aui-surface, var(--ui-ack-card)); }
.ui-ack__dot[data-head] circle { fill: var(--ui-ack-head); stroke: var(--aui-surface, var(--ui-ack-card)); }
.ui-ack__dot { animation: ui-ack-pop 180ms var(--ui-ack-ease) both; transform-box: fill-box; transform-origin: center; }
/* A new checkpoint: one light band sweeps across its dot, once */
.ui-ack__glint { transform-box: fill-box; transform-origin: center; animation: ui-ack-glint 700ms 120ms ease-in-out both; }

.ui-ack__row {
  position: relative;
  display: flex;
  align-items: center;
  gap: 8px;
  height: var(--ui-ack-row);
  padding: 0 14px 0 var(--ui-ack-gutter);
  outline: none;
  color: var(--ui-ack-ink);
  transition: padding-left 240ms var(--ui-ack-ease);
  animation: ui-ack-rise 180ms var(--ui-ack-ease) both;
}
/* The hover and focus well, inset from the card's edges */
.ui-ack__row::before {
  content: "";
  position: absolute;
  inset: 2px 6px;
  z-index: -1;
  border-radius: calc(var(--aui-radius-sm, 7px) + 1px);
  background: var(--ui-ack-hover);
  opacity: 0;
  transition: opacity 150ms ease;
}
.ui-ack__row:hover::before, .ui-ack__row:focus-visible::before { opacity: 1; }
.ui-ack__row:focus-visible::before { outline: 2px solid var(--ui-ack-focus); outline-offset: -2px; }
.ui-ack__list { isolation: isolate; }

/* An attempt left behind fades back – it's still there to rewind to */
.ui-ack__row:not([data-live]) > :not(.ui-ack__rewind) { opacity: var(--ui-ack-dim); transition: opacity 200ms ease; }
.ui-ack__row:not([data-live]):is(:hover, :focus-visible) > :not(.ui-ack__rewind) { opacity: 0.8; }

/* The tool's mark on a small white tile */
.ui-ack__icon { display: grid; flex: none; place-items: center; width: 20px; height: 20px; margin-right: -1px; border-radius: 6px; background: var(--ui-ack-card); box-shadow: var(--ui-ack-edge); }
.ui-ack__icon > svg { width: 12px; height: 12px; }
.ui-ack__name { flex: 0 1 auto; min-width: 0; overflow: hidden; white-space: nowrap; text-overflow: ellipsis; transition: opacity 200ms ease; }
/* While the agent works toward it, a light shimmer runs over the title */
.ui-ack__row[data-status="running"] .ui-ack__name {
  background: linear-gradient(90deg, var(--ui-ack-ink) 0 40%, var(--ui-ack-faint) 50%, var(--ui-ack-ink) 60% 100%) 0 0 / 250% 100%;
  -webkit-background-clip: text;
  background-clip: text;
  color: transparent;
  animation: ui-ack-shine 800ms linear infinite;
}
.ui-ack__row[data-status="stopped"] .ui-ack__name { color: var(--ui-ack-muted); }

.ui-ack__attempt, .ui-ack__badge {
  flex: none;
  height: 20px;
  padding: 0 8px;
  border-radius: 999px;
  background: var(--ui-ack-chip);
  font-size: 11.5px;
  font-weight: 500;
  line-height: 20px;
  color: var(--ui-ack-text);
  white-space: nowrap;
}
.ui-ack__badge { background: var(--ui-ack-failed-bg); color: var(--ui-ack-failed-ink); }

/* Files and time on the right – Rewind takes their place on hover, the row never changes size */
.ui-ack__meta { display: flex; flex: none; align-items: center; gap: 10px; margin-left: auto; font-size: 12.5px; line-height: 18px; color: var(--ui-ack-muted); font-variant-numeric: tabular-nums; white-space: nowrap; transition: opacity 150ms ease; }
.ui-ack__time { min-width: 30px; text-align: right; }
.ui-ack__files, .ui-ack__stopped { color: var(--ui-ack-faint); }
/* A fixed column, so the folders line up from row to row */
.ui-ack__files { display: inline-flex; align-items: center; gap: 4px; width: 62px; }
.ui-ack__files svg { color: var(--ui-ack-muted); }

.ui-ack__rewind {
  position: absolute;
  top: 50%;
  /* Even room to the hover well on every side: it's 28px tall, the button 22px – so 3px above, below and right */
  right: 9px;
  display: inline-flex;
  align-items: center;
  gap: 5px;
  height: 22px;
  margin: 0;
  padding: 0 10px 0 8px;
  border: 0;
  border-radius: 999px;
  background: var(--aui-surface, var(--ui-ack-card));
  box-shadow: var(--ui-ack-edge);
  font: inherit;
  font-size: 12px;
  font-weight: 600;
  line-height: 16px;
  color: var(--ui-ack-ink);
  cursor: pointer;
  opacity: 0;
  pointer-events: none;
  transform: translateY(-50%) scale(0.96);
  transition: opacity 150ms ease, transform 150ms ease;
}
.ui-ack__rewind svg { color: var(--ui-ack-muted); }
.ui-ack__row:is(:hover, :focus-visible) .ui-ack__rewind { opacity: 1; pointer-events: auto; transform: translateY(-50%); }
.ui-ack__row:has(.ui-ack__rewind):is(:hover, :focus-visible) .ui-ack__meta { opacity: 0; }
.ui-ack__rewind:active { transform: translateY(-50%) scale(0.97); }
@media (hover: none) {
  .ui-ack__rewind { right: 6px; height: 28px; }
}

@container ui-ack (max-width: 440px) {
  .ui-ack__task, .ui-ack__files { display: none; }
}

@keyframes ui-ack-draw { from { stroke-dashoffset: 1; } }
@keyframes ui-ack-pop { from { opacity: 0; transform: scale(0.4); } }
@keyframes ui-ack-rise { from { opacity: 0; transform: translateY(4px); } }
@keyframes ui-ack-glint { from { transform: translateX(-10px) rotate(20deg); } to { transform: translateX(10px) rotate(20deg); } }
@keyframes ui-ack-shine { from { background-position: 100% 0; } to { background-position: 0 0; } }

@media (prefers-reduced-motion: reduce) {
  .ui-ack *, .ui-ack *::before, .ui-ack *::after { animation: none !important; transition: none !important; }
  .ui-ack__row[data-status="running"] .ui-ack__name { background: none; color: var(--ui-ack-ink); }
  .ui-ack__glint { display: none; }
}

/* Dark mode: follows a .dark class or data-theme="dark" on any ancestor, e.g. <html> */
:where(.dark, [data-theme="dark"]) .ui-ack {
  --ui-ack-tray: var(--aui-subtle, #19191c);
  --ui-ack-card: #232326;
  --ui-ack-strong: var(--aui-ink, #ededed);
  --ui-ack-ink: var(--aui-ink, #ededed);
  --ui-ack-text: var(--aui-muted, #a1a1a6);
  --ui-ack-muted: var(--aui-muted, #7c7c82);
  --ui-ack-faint: var(--aui-placeholder, #4a4a50);
  --ui-ack-line: var(--aui-border, #2a2a2e);
  --ui-ack-hover: var(--aui-subtle, rgba(255, 255, 255, 0.04));
  --ui-ack-chip: var(--aui-subtle, #2c2c30);
  --ui-ack-accent: var(--aui-blue, #4fb0fe);
  --ui-ack-link: var(--aui-info, #4fb0fe);
  --ui-ack-rail: #3a3a40;
  --ui-ack-dot: var(--aui-blue, #4fb0fe);
  --ui-ack-head: var(--aui-blue, #4fb0fe);
  --ui-ack-failed-bg: #3b1c14;
  --ui-ack-failed-ink: var(--aui-danger, #ff8a7a);
  --ui-ack-focus: var(--aui-focus, rgba(77, 141, 255, 0.8));
  --ui-ack-edge: 0 0 0 1px var(--ui-ack-line), 0 1px 2px rgba(0, 0, 0, 0.3);
}
`;
