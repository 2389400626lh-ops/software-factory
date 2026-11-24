"use client";

/*
 * affectUI Pro – licensed under https://www.affectui.com/license, not under this project's open-source license. Don't copy it out of this project.
 */
import { useLayoutEffect, useRef, useState, type CSSProperties, type KeyboardEvent, type ReactNode } from "react";

/*
 * Root Cause Tree – how an agent finds out why a run failed, as a fault tree, in a single self-contained file.
 *   · the failure sits on top; under it every hypothesis the agent has, joined like a fault tree – an "OR" chip where
 *     one cause is enough, an "AND" chip where they only fail together
 *   · the agent checks them one by one: the one it checks shimmers, ruled-out ones turn gray and dashed but stay,
 *     a confirmed one gets its badge – and the way from the root cause up to the failure draws itself in blue
 *   · a click on a hypothesis shows its evidence under the tree – the log line, tool call or diff – with Fix and
 *     Retry from here for a root cause
 * Wide containers lay it out top-down; narrow ones as an indented list. The styles are injected below.
 * Classic style: every card is a white card on its own gray layer – what it is on the white, how it stands on the gray under it.
 */

export type CauseStatus = "open" | "checking" | "ruled-out" | "confirmed";

export type Evidence = {
  /** What kind of proof it is – shown as its label, e.g. "Log", "Tool call", "Diff" */
  kind: string;
  /** Where it's from, e.g. a file or the tool's name */
  source?: string;
  /** The lines themselves, shown as code */
  content: string;
};

export type Cause = {
  id: string;
  /** The hypothesis in a few words – e.g. "Discount sent as percent" */
  title: string;
  /** For its children: "or" when one of them is enough, "and" when they only cause it together – defaults to "or" */
  gate?: "and" | "or";
  /** Defaults to "open" – not checked yet */
  status?: CauseStatus;
  /** Why it was ruled out or confirmed, in a sentence */
  verdict?: string;
  evidence?: Evidence;
  /** A small mark before the title – e.g. the logo of the tool or service it's about */
  icon?: ReactNode;
  /** The files it touches – the first shows as a chip on the card, the rest as "+2" */
  files?: string[];
  /** When it was checked, in ms from the start of the run */
  at?: number;
  children?: Cause[];
};

export type RootCauseTreeProps = {
  /** The failure on top – its children are the first hypotheses */
  failure: Cause & { detail?: string };
  /** Fix or retry from a confirmed root cause. Without it, the evidence is read only */
  onAction?: (cause: Cause, action: "fix" | "retry") => void;
  /** Formats when a hypothesis was checked – defaults to 0:42 */
  formatTime?: (ms: number) => string;
  title?: string;
  className?: string;
};

/* ---------- Helpers ---------- */

/** The tree's geometry: a hypothesis' card, the room between cards and between rows */
const NODE_H = 84;
const GAP = 12;
const LEVEL = 44;
const RADIUS = 8;
/** A card is as wide as the longest title needs – the failure on its own, every hypothesis alike – never narrower than these */
const CARD_MIN = 150;
/** With room to spare, the hypotheses' cards grow up to this */
const CARD_MAX = 184;
const ROOT_MIN = 204;
/** A title longer than this ends in "…" instead of widening the cards – the evidence below shows it whole */
const TITLE_MAX = 232;
const ROOT_MAX = 300;
/** Around the title: the padding, the tool's tile and the gap after it */
const CHROME = 10 + 18 + 7 + 10 + 2;

const pad2 = (n: number) => String(n).padStart(2, "0");
const clock = (ms: number) => {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s >= 3600) return `${Math.floor(s / 3600)}:${pad2(Math.floor((s % 3600) / 60))}:${pad2(s % 60)}`;
  return `${Math.floor(s / 60)}:${pad2(s % 60)}`;
};
const hypotheses = (n: number) => `${n} ${n === 1 ? "hypothesis" : "hypotheses"}`;
/** Next to the title: how many there are and how many are ruled out – short where there's little room */
const summary = (n: number, ruled: number, short: boolean) => (!n ? "No hypotheses yet" : short ? `${ruled}/${n} ruled out` : `${hypotheses(n)} · ${ruled} ruled out`);

type Placed = {
  c: Cause;
  depth: number;
  /** Center and top, in the tree's own coordinates; the width of its row */
  cx: number;
  y: number;
  w: number;
  parent?: Placed;
  kids: Placed[];
  /** On the way from a confirmed root cause up to the failure */
  path: boolean;
};

/** How wide a title is set in the card's font – measured once per text, estimated where there's no canvas */
const widths = new Map<string, number>();
let ctx: CanvasRenderingContext2D | null | undefined;
const textWidth = (text: string, root: boolean) => {
  const key = `${root ? 1 : 0}${text}`;
  const known = widths.get(key);
  if (known !== undefined) return known;
  if (ctx === undefined) ctx = typeof document !== "undefined" ? document.createElement("canvas").getContext("2d") : null;
  let w = text.length * 7.4;
  if (ctx) {
    ctx.font = `500 13px Inter, InterVariable, ui-sans-serif, system-ui, -apple-system, "Segoe UI", Roboto, sans-serif`;
    w = ctx.measureText(text).width;
  }
  widths.set(key, w);
  return w;
};

/**
 * A fault tree: the failure on top, every hypothesis under the one it belongs to, a parent over the middle of its
 * children. The failure's card fits its own title; every hypothesis' card is as wide as the longest of their titles needs,
 * so every title stays on one line
 */
function layout(root: Cause, fill = 0) {
  const rows: number[] = [];
  const measure = (c: Cause, depth: number) => {
    const need = Math.min(depth === 0 ? ROOT_MAX : TITLE_MAX, Math.ceil(textWidth(c.title, depth === 0) + (c.icon ? CHROME : CHROME - 25)));
    rows[depth] = Math.max(rows[depth] ?? 0, need, depth === 0 ? ROOT_MIN : CARD_MIN);
    for (const k of c.children ?? []) measure(k, depth + 1);
  };
  measure(root, 0);
  // Every hypothesis row alike, so the cards under the failure all match: with a width to fill, they share it – a title
  // that doesn't fit then ends in "…" instead of tipping the tree into a list; without one, as wide as the longest title needs
  const need = Math.max(...rows.slice(1));
  const card = fill ? Math.max(CARD_MIN, Math.min(fill, Math.max(CARD_MAX, need))) : need;
  for (let d = 1; d < rows.length; d++) rows[d] = card;
  // How wide a card and everything under it is
  const span = new Map<Cause, number>();
  const size = (c: Cause, depth: number): number => {
    const kids = c.children ?? [];
    const under = kids.reduce((n, k) => n + size(k, depth + 1), 0) + Math.max(0, kids.length - 1) * GAP;
    const w = Math.max(rows[depth], under);
    span.set(c, w);
    return w;
  };
  const width = size(root, 0);
  const all: Placed[] = [];
  const place = (c: Cause, depth: number, left: number, parent?: Placed): Placed => {
    const box = span.get(c)!;
    const p: Placed = { c, depth, cx: left + box / 2, y: depth * (NODE_H + LEVEL), w: rows[depth], parent, kids: [], path: false };
    all.push(p);
    const kids = c.children ?? [];
    const under = kids.reduce((n, k) => n + span.get(k)!, 0) + Math.max(0, kids.length - 1) * GAP;
    let x = left + (box - under) / 2;
    for (const k of kids) {
      p.kids.push(place(k, depth + 1, x, p));
      x += span.get(k)! + GAP;
    }
    return p;
  };
  const top = place(root, 0, 0);
  // A confirmed cause lights the way up to the failure
  for (const p of all) {
    if ((p.c.status ?? "open") !== "confirmed" || p.depth === 0) continue;
    for (let q: Placed | undefined = p; q; q = q.parent) q.path = true;
  }
  return { all, top, width, height: rows.length * (NODE_H + LEVEL) - LEVEL };
}

/** From a hypothesis' top up to its parent: up, along the shared bar under the parent, then up into it – rounded corners */
const edge = (p: Placed) => {
  const q = p.parent!;
  const x1 = p.cx;
  const y1 = p.y;
  const x2 = q.cx;
  const y2 = q.y + NODE_H;
  const bar = y2 + LEVEL * 0.62;
  if (Math.abs(x1 - x2) < 1) return `M${x1} ${y1}V${y2}`;
  const s = Math.sign(x2 - x1);
  const r = Math.min(RADIUS, Math.abs(x2 - x1) / 2, y1 - bar, bar - y2);
  return `M${x1} ${y1}V${bar + r}Q${x1} ${bar} ${x1 + s * r} ${bar}H${x2 - s * r}Q${x2} ${bar} ${x2} ${bar - r}V${y2}`;
};

/* ---------- Icons ---------- */

/* The mark, status glyphs and the warning: drawn for affectUI after Hugeicons Free (MIT, © Hugeicons, hugeicons.com) */
const TreeMark = () => (
  <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">
    <path d="M8 5.2v2.3M4 10.5V8.6h8v1.9" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" opacity="0.45" />
    <rect x="5.4" y="1.6" width="5.2" height="3.6" rx="1.2" fill="currentColor" />
    <circle cx="4" cy="12.4" r="1.9" fill="currentColor" />
    <circle cx="12" cy="12.4" r="1.9" fill="currentColor" />
  </svg>
);
const Spinner = () => (
  <svg className="ui-rct__spin" width="10" height="10" viewBox="0 0 24 24" fill="none" aria-hidden="true">
    <circle cx="12" cy="12" r="8.5" stroke="currentColor" strokeOpacity="0.25" strokeWidth="3" />
    <path d="M12 3.5A8.5 8.5 0 0 1 20.5 12" stroke="currentColor" strokeLinecap="round" strokeWidth="3" />
  </svg>
);
const Glyph = ({ status }: { status: CauseStatus }) => {
  if (status === "checking") return <Spinner />;
  if (status === "ruled-out")
    return (
      <svg width="10" height="10" viewBox="0 0 24 24" fill="none" aria-hidden="true">
        <path d="M18 6L6 18M6 6l12 12" stroke="currentColor" strokeWidth="2.6" strokeLinecap="round" />
      </svg>
    );
  if (status === "confirmed")
    return (
      <svg width="10" height="10" viewBox="0 0 24 24" aria-hidden="true">
        <circle cx="12" cy="12" r="7" fill="currentColor" />
      </svg>
    );
  return (
    <svg width="10" height="10" viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <circle cx="12" cy="12" r="7" stroke="currentColor" strokeWidth="2.4" />
    </svg>
  );
};
const Warning = () => (
  <svg width="12" height="12" viewBox="0 0 24 24" fill="none" aria-hidden="true">
    <path
      d="M13.9248 21H10.0752C5.44476 21 3.12955 21 2.27636 19.4939C1.42317 17.9879 2.60736 15.9914 4.97574 11.9985L6.90057 8.75333C9.17559 4.91778 10.3131 3 12 3C13.6869 3 14.8244 4.91777 17.0994 8.75332L19.0243 11.9985C21.3926 15.9914 22.5768 17.9879 21.7236 19.4939C20.8704 21 18.5552 21 13.9248 21Z"
      stroke="currentColor"
      strokeLinecap="round"
      strokeLinejoin="round"
      strokeWidth="2"
    />
    <path d="M12 9V13" stroke="currentColor" strokeLinecap="round" strokeWidth="2.2" />
    <path d="M12 16.8V17" stroke="currentColor" strokeLinecap="round" strokeWidth="2.6" />
  </svg>
);

/* The file chip: a page with its corner folded, in two grays – drawn for affectUI */
const FileIcon = () => (
  <svg width="11" height="11" viewBox="0 0 12 12" fill="none" aria-hidden="true">
    <path d="M2.4 1.9c0-.55.45-1 1-1h3.4l2.8 2.8v6.4c0 .55-.45 1-1 1H3.4c-.55 0-1-.45-1-1Z" fill="currentColor" opacity="0.45" />
    <path d="M6.8.9v1.9c0 .5.4.9.9.9h1.9Z" fill="currentColor" />
  </svg>
);
/** The first file by its name, the others as a count */
const base = (path: string) => path.split("/").filter(Boolean).pop() ?? path;
function Files({ files }: { files: string[] }) {
  return (
    <>
      <span className="ui-rct__file" title={files.join("\n")}>
        <FileIcon />
        <span className="ui-rct__file-name">{base(files[0])}</span>
      </span>
      {files.length > 1 && <span className="ui-rct__file-more">+{files.length - 1}</span>}
    </>
  );
}

const WORD: Record<CauseStatus, string> = { open: "Not checked", checking: "Checking", "ruled-out": "Ruled out", confirmed: "Confirmed" };

/* ---------- Component ---------- */

export function RootCauseTree({ failure, onAction, formatTime = clock, title = "Root cause", className }: RootCauseTreeProps) {
  const treeRef = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(0);
  useLayoutEffect(() => {
    const el = treeRef.current;
    if (!el) return;
    setWidth(el.clientWidth);
    const ro = new ResizeObserver(() => setWidth(el.clientWidth));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  // The width each column could have – one column per hypothesis that doesn't split; the cards grow into it up to CARD_MAX
  // (or what the longest title needs), and shrink with it down to CARD_MIN
  const leaves = (c: Cause): number => (c.children?.length ? c.children.reduce((n, k) => n + leaves(k), 0) : 1);
  const columns = Math.max(1, leaves(failure));
  const fill = width ? Math.floor((width - (columns - 1) * GAP) / columns) : 0;
  const { all, top, width: needed, height } = layout(failure, fill);
  const narrow = width > 0 && width < needed;
  const offset = Math.max(0, ((width || needed) - needed) / 2);
  const hyps = all.filter((p) => p.depth > 0);
  const status = (p: Placed) => p.c.status ?? "open";
  const ruled = hyps.filter((p) => status(p) === "ruled-out").length;
  const checking = hyps.some((p) => status(p) === "checking");
  const found = hyps.filter((p) => status(p) === "confirmed" && !p.kids.length);
  // The failure is explained once a hypothesis right under it is confirmed – under an AND only when all of it is
  const solved = top.kids.some((p) => status(p) === "confirmed");
  const isRoot = (p: Placed) => status(p) === "confirmed" && !p.kids.length;

  // What the panel shows: what you picked – else what's being checked, the root cause, or the failure itself
  const [picked, setPicked] = useState<string | null>(null);
  const shown = all.find((p) => p.c.id === picked) ?? hyps.find((p) => status(p) === "checking") ?? found[0] ?? top;
  // One tab stop for the tree: the card that had focus last
  const [stop, setStop] = useState<string | null>(null);
  const current = all.find((p) => p.c.id === stop) ?? top;

  const focusCard = (p: Placed) => {
    setStop(p.c.id);
    treeRef.current?.querySelector<HTMLElement>(`[data-id="${CSS.escape(p.c.id)}"]`)?.focus();
  };
  const onKey = (e: KeyboardEvent<HTMLDivElement>) => {
    const p = current;
    const order = all;
    const i = order.indexOf(p);
    // Left and right go along the whole row, from one branch into the next
    const row = all.filter((q) => q.depth === p.depth).sort((a, b) => a.cx - b.cx);
    const k = row.indexOf(p);
    let to: Placed | undefined;
    if (e.key === "ArrowDown") to = narrow ? order[i + 1] : p.kids[0];
    else if (e.key === "ArrowUp") to = narrow ? order[i - 1] : p.parent;
    else if (e.key === "ArrowRight") to = narrow ? p.kids[0] : row[k + 1];
    else if (e.key === "ArrowLeft") to = narrow ? p.parent : row[k - 1];
    else if (e.key === "Home") to = order[0];
    else if (e.key === "End") to = order[order.length - 1];
    else if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      setPicked(picked === p.c.id ? null : p.c.id);
      return;
    } else if (e.key === "Escape" && picked) {
      e.preventDefault();
      setPicked(null);
      return;
    }
    if (!to) return;
    e.preventDefault();
    focusCard(to);
  };

  const card = (p: Placed) => {
    const st = status(p);
    const root = p.depth === 0;
    const label = root
      ? `${p.c.title}, failed${solved ? ", root cause found" : checking ? ", investigating" : ""}`
      : `${p.c.title}, ${isRoot(p) ? "root cause" : WORD[st].toLowerCase()}${p.kids.length ? `, ${(p.c.gate ?? "or") === "and" ? "all" : "any"} of ${p.kids.length} below` : ""}`;
    return (
      <div
        key={p.c.id}
        role="treeitem"
        aria-level={p.depth + 1}
        aria-setsize={p.parent ? p.parent.kids.length : 1}
        aria-posinset={p.parent ? p.parent.kids.indexOf(p) + 1 : 1}
        aria-selected={shown === p}
        aria-label={label}
        tabIndex={current === p ? 0 : -1}
        data-id={p.c.id}
        data-status={root ? "failed" : st}
        data-root={root ? "" : undefined}
        data-path={p.path ? "" : undefined}
        data-dim={picked && picked !== p.c.id ? "" : undefined}
        className="ui-rct__card"
        style={narrow ? ({ "--ui-rct-depth": p.depth } as CSSProperties) : { left: offset + p.cx - p.w / 2, top: p.y, width: p.w }}
        onFocus={() => setStop(p.c.id)}
        onClick={() => setPicked(picked === p.c.id ? null : p.c.id)}
      >
        <span className="ui-rct__card-in">
          <span className="ui-rct__card-top">
            {p.c.icon && <span className="ui-rct__tile">{p.c.icon}</span>}
            <span className="ui-rct__name" dir="auto" title={p.c.title}>
              {p.c.title}
            </span>
            {narrow && p.kids.length > 0 && <span className="ui-rct__gate ui-rct__gate--inline">{(p.c.gate ?? "or").toUpperCase()}</span>}
          </span>
          {/* The files it's about – the row stays even without, so every card keeps its size */}
          <span className="ui-rct__files">{p.c.files?.length ? <Files files={p.c.files} /> : null}</span>
        </span>
        {/* How it stands: on the gray layer, under the white card */}
        <span className="ui-rct__meta">
          <span className="ui-rct__glyph">{root ? <Warning /> : <Glyph status={st} />}</span>
          {root ? (
            <>
              <span className="ui-rct__badge" data-kind="failed">
                Failed
              </span>
              <span className="ui-rct__detail" dir="auto">
                {failure.detail}
              </span>
              {solved ? (
                <span className="ui-rct__badge" data-kind="found" key="found">
                  Cause found
                </span>
              ) : checking ? (
                <span className="ui-rct__state ui-rct__state--live">Investigating</span>
              ) : null}
            </>
          ) : isRoot(p) ? (
            <span className="ui-rct__badge" data-kind="root" key="root">
              Root cause
            </span>
          ) : (
            <span className="ui-rct__state" data-status={st}>
              {WORD[st]}
              {st !== "open" && st !== "checking" && p.c.at !== undefined && ` · ${formatTime(p.c.at)}`}
            </span>
          )}
        </span>
      </div>
    );
  };

  const st = status(shown);
  // The panel's height follows its content, so it can ease between them
  const panelRef = useRef<HTMLDivElement>(null);
  const [panelH, setPanelH] = useState<number | undefined>(undefined);
  useLayoutEffect(() => {
    const el = panelRef.current;
    if (!el) return;
    setPanelH(el.offsetHeight);
    const ro = new ResizeObserver(() => setPanelH(el.offsetHeight));
    ro.observe(el);
    return () => ro.disconnect();
  }, [shown.c.id]);
  const action = onAction && isRoot(shown);

  return (
    <div className={["ui-rct", className].filter(Boolean).join(" ")} data-narrow={narrow ? "" : undefined}>
      <style href="ui-root-cause-tree" precedence="default">
        {css}
      </style>

      <header className="ui-rct__head">
        <span className="ui-rct__mark">
          <TreeMark />
        </span>
        <span className="ui-rct__title" dir="auto">
          {title}
        </span>
        <span className="ui-rct__live" data-on={checking ? "" : undefined} aria-hidden={checking ? undefined : true}>
          <Spinner />
          Investigating
        </span>
        <span className="ui-rct__sum" aria-live="polite">
          {summary(hyps.length, ruled, narrow)}
        </span>
      </header>

      <div ref={treeRef} className="ui-rct__tree" role="tree" aria-label={`Why ${failure.title}`} style={narrow ? undefined : { height }} onKeyDown={onKey}>
        {!narrow && width > 0 && (
          <svg className="ui-rct__lines" width={width} height={height} aria-hidden="true">
            {hyps.map((p) => (
              <path key={p.c.id} className="ui-rct__line" data-status={status(p)} d={edge(p)} transform={`translate(${offset} 0)`} />
            ))}
            {/* The way from the root cause up to the failure, drawn over the rest – it draws itself once it's found, from the cause up */}
            {hyps
              .filter((p) => p.path)
              .map((p) => (
                <path
                  key={`${p.c.id}:path`}
                  className="ui-rct__line ui-rct__line--path"
                  d={edge(p)}
                  pathLength={1}
                  transform={`translate(${offset} 0)`}
                  style={{ "--ui-rct-step": Math.max(...all.map((q) => q.depth)) - p.depth } as CSSProperties}
                />
              ))}
          </svg>
        )}
        {!narrow &&
          width > 0 &&
          all
            .filter((p) => p.kids.length > 0)
            .map((p) => (
              <span
                key={`${p.c.id}:gate`}
                className="ui-rct__gate"
                data-path={p.kids.some((k) => k.path) ? "" : undefined}
                style={{ left: offset + p.cx, top: p.y + NODE_H + LEVEL * 0.31 }}
                title={(p.c.gate ?? "or") === "and" ? "All of these together" : "Any one of these"}
              >
                {(p.c.gate ?? "or").toUpperCase()}
              </span>
            ))}
        {(narrow || width > 0) && all.map(card)}
      </div>

      {/* The hypothesis you picked – or what's being checked, or the root cause – with its evidence */}
      {/* The card grows and shrinks with what's in it – short when there's nothing to show yet, smoothly */}
      <section className="ui-rct__panel" aria-label="Evidence" aria-live="polite" data-status={shown === top ? "failed" : st} style={{ height: panelH }}>
        <div className="ui-rct__panel-in" ref={panelRef} key={shown.c.id}>
          <div className="ui-rct__panel-head">
            {shown.c.icon ? <span className="ui-rct__tile">{shown.c.icon}</span> : <span className="ui-rct__glyph">{shown === top ? <Warning /> : <Glyph status={st} />}</span>}
            <span className="ui-rct__panel-name" dir="auto">
              {shown.c.title}
            </span>
            {shown !== top && (
              <span className="ui-rct__panel-meta">
                {isRoot(shown) ? "Root cause" : WORD[st]}
                {shown.c.at !== undefined && st !== "open" && st !== "checking" && ` · ${formatTime(shown.c.at)}`}
              </span>
            )}
          </div>
          <div className="ui-rct__panel-card">
            {shown.c.verdict ? (
              <p className="ui-rct__verdict" dir="auto">
                {shown.c.verdict}
              </p>
            ) : (
              <p className="ui-rct__verdict ui-rct__verdict--quiet">
                {shown === top
                  ? solved
                    ? ""
                    : hyps.length
                      ? `${hypotheses(hyps.length)} to check.`
                      : "No hypotheses yet."
                  : st === "checking"
                    ? "Checking this now…"
                    : "Not checked yet."}
              </p>
            )}
            {/* Every file it touches, with its full path – the card only has room for the first */}
            {shown.c.files?.length ? (
              <ul className="ui-rct__panel-files" aria-label="Files">
                {shown.c.files.map((f, i) => (
                  <li key={`${i}:${f}`} className="ui-rct__file" title={f}>
                    <FileIcon />
                    <span className="ui-rct__file-name" dir="auto">
                      {f}
                    </span>
                  </li>
                ))}
              </ul>
            ) : null}
            {shown.c.evidence && (
              <div className="ui-rct__evidence">
                <span className="ui-rct__label">
                  {shown.c.evidence.kind}
                  {shown.c.evidence.source && <span className="ui-rct__source">{shown.c.evidence.source}</span>}
                </span>
                {/* It scrolls when it's long – so it takes focus, to scroll it with the keys */}
                <pre className="ui-rct__code" tabIndex={0} aria-label={shown.c.evidence.kind}>
                  {shown.c.evidence.content}
                </pre>
              </div>
            )}
          </div>
          {action && (
            <div className="ui-rct__actions">
              <button type="button" className="ui-rct__btn" onClick={() => onAction(shown.c, "retry")}>
                Retry from here
              </button>
              <button type="button" className="ui-rct__btn ui-rct__btn--primary" onClick={() => onAction(shown.c, "fix")}>
                Fix it
              </button>
            </div>
          )}
        </div>
      </section>
    </div>
  );
}

const css = /* css */ `
/* Colors, sizes and motion as variables – override them on .ui-rct */
.ui-rct {
  --ui-rct-tray: var(--aui-subtle, #f0f0f0);
  --ui-rct-card: #ffffff;
  --ui-rct-strong: var(--aui-ink, #171717);
  --ui-rct-ink: var(--aui-ink, #171717);
  --ui-rct-text: var(--aui-muted, #6b6b6b);
  --ui-rct-muted: var(--aui-muted, #8a8a8a);
  --ui-rct-faint: var(--aui-placeholder, #b8b8b8);
  --ui-rct-line: var(--aui-border, #ececec);
  --ui-rct-fill: var(--aui-subtle, #f2f2f2);
  --ui-rct-well: var(--aui-subtle, #f7f7f7);
  /* The lines are solid colors, never see-through, so lines that meet keep their color */
  --ui-rct-rail: #d6d6d6;
  --ui-rct-path: #83c7fe;
  --ui-rct-brand-bg: #eaf1ff;
  --ui-rct-brand-fg: #2f6bff;
  --ui-rct-danger-bg: #fdecea;
  --ui-rct-danger-fg: var(--aui-danger, #c4320a);
  --ui-rct-focus: var(--aui-focus, rgba(0, 96, 226, 0.7));
  --ui-rct-solid: var(--aui-primary, #171717);
  --ui-rct-on-solid: var(--aui-on-primary, #ffffff);
  --ui-rct-shine: rgba(0, 0, 0, 0.22);
  /* A 1px edge and a soft lift */
  --ui-rct-shadow: 0 0 0 1px var(--ui-rct-line), 0 1px 2px rgba(0, 0, 0, 0.04);
  --ui-rct-shadow-hover: 0 0 0 1px #e2e2e2, 0 2px 6px -2px rgba(0, 0, 0, 0.12);
  /* A ruled-out hypothesis: flat, the hairline only – same shape as the shadow, so it fades between them */
  --ui-rct-shadow-off: 0 0 0 1px var(--ui-rct-line), 0 1px 2px rgba(0, 0, 0, 0);
  /* How far what you didn't pick fades */
  --ui-rct-dim: 0.5;
  --ui-rct-mono: var(--aui-font-mono, ui-monospace, "SF Mono", "JetBrains Mono", Menlo, Consolas, monospace);
  --ui-rct-ease: cubic-bezier(0.32, 0.72, 0.24, 1);
  position: relative;
  box-sizing: border-box;
  width: 100%;
  font-family: var(--aui-font, "Inter", "InterVariable", ui-sans-serif, system-ui, -apple-system, "Segoe UI", Roboto, sans-serif);
  font-size: 13px;
  font-weight: 400;
  line-height: 20px;
  color: var(--ui-rct-text);
  text-align: left;
  -webkit-font-smoothing: antialiased;
}
.ui-rct *, .ui-rct *::before, .ui-rct *::after { box-sizing: border-box; }
:where(.ui-rct) button { margin: 0; padding: 0; border: 0; background: none; font: inherit; color: inherit; text-align: inherit; cursor: pointer; -webkit-tap-highlight-color: transparent; }
.ui-rct :is(button, .ui-rct__code):focus-visible { outline: 2px solid var(--ui-rct-focus); outline-offset: 2px; }
.ui-rct p { margin: 0; }
.ui-rct svg { display: block; flex: none; }

/* ----- The bar on top ----- */
.ui-rct__head { display: flex; align-items: center; gap: 8px; min-width: 0; padding: 0 2px 14px; }
.ui-rct__mark { display: grid; flex: none; place-items: center; width: 16px; color: var(--ui-rct-muted); }
.ui-rct__title { flex: 0 1 auto; min-width: 0; overflow: hidden; font-weight: 500; color: var(--ui-rct-strong); white-space: nowrap; text-overflow: ellipsis; }
.ui-rct__live { display: inline-flex; flex: none; align-items: center; gap: 4px; height: 18px; margin-left: auto; padding: 0 6px 0 4px; border-radius: calc(var(--aui-radius-sm, 7px) - 3px); background: var(--ui-rct-brand-bg); font-size: 11px; font-weight: 500; line-height: 16px; color: var(--ui-rct-brand-fg); white-space: nowrap; opacity: 0; transition: opacity 200ms ease; }
.ui-rct__live[data-on] { opacity: 1; }
.ui-rct__sum { flex: none; min-width: 156px; font-size: 12px; line-height: 16px; color: var(--ui-rct-muted); text-align: right; font-variant-numeric: tabular-nums; white-space: nowrap; }

/* ----- The tree ----- */
.ui-rct__tree { position: relative; outline: none; }
.ui-rct__lines { position: absolute; top: 0; left: 0; overflow: visible; pointer-events: none; }
.ui-rct__line { fill: none; stroke: var(--ui-rct-rail); stroke-width: 1.5; stroke-linecap: round; stroke-linejoin: round; transition: stroke 300ms ease; }
.ui-rct__line[data-status="ruled-out"] { stroke-dasharray: 2 4; }
/* The way up from the root cause: blue, drawing itself from the cause up, one step after the other */
.ui-rct__line--path { stroke: var(--ui-rct-path); stroke-dasharray: 1; stroke-dashoffset: 0; animation: ui-rct-draw 520ms calc(var(--ui-rct-step) * 380ms) var(--ui-rct-ease) both; }

/* AND / OR: a quiet chip on the line under a hypothesis that splits */
.ui-rct__gate { position: absolute; z-index: 1; height: 16px; padding: 0 5px; border-radius: calc(var(--aui-radius-sm, 7px) - 3px); background: var(--ui-rct-card); box-shadow: var(--ui-rct-shadow); font-size: 9.5px; font-weight: 600; line-height: 16px; letter-spacing: 0.5px; color: var(--ui-rct-muted); transform: translate(-50%, -50%); transition: color 300ms ease, box-shadow 300ms ease; }
.ui-rct__gate[data-path] { color: var(--ui-rct-brand-fg); }

/* A hypothesis: always the same size, whatever it turns out to be */
/* The gray layer: the white card on top, its state under it – together always the same height */
.ui-rct__card { position: absolute; z-index: 1; display: grid; grid-template-rows: minmax(0, 1fr) auto; height: ${NODE_H}px; padding: 3px; border-radius: calc(var(--aui-radius-lg, 16px) - 4px); background: var(--ui-rct-tray); outline: none; cursor: pointer; transition: opacity 200ms ease; }
.ui-rct__card-in { display: grid; align-content: space-between; gap: 6px; min-width: 0; padding: 7px 8px; border-radius: calc(var(--aui-radius-lg, 16px) - 7px); background: var(--aui-surface, var(--ui-rct-card)); box-shadow: var(--aui-shadow-card, var(--ui-rct-shadow)); transition: box-shadow 300ms ease, background-color 300ms ease; }
@media (hover: hover) {
  .ui-rct__card:hover .ui-rct__card-in { box-shadow: var(--ui-rct-shadow-hover); }
}
.ui-rct__card[aria-selected="true"] .ui-rct__card-in { box-shadow: var(--ui-rct-shadow-hover); }
.ui-rct__card[data-dim] { opacity: var(--ui-rct-dim); }
/* Ruled out: it fades back flat, but stays where it was */
.ui-rct__card[data-status="ruled-out"] .ui-rct__card-in { background: transparent; box-shadow: var(--ui-rct-shadow-off); }
.ui-rct__card[data-status="ruled-out"] .ui-rct__name { color: var(--ui-rct-muted); }
/* The keyboard's ring – an outline, so it shows on every card, whatever its state, and stays sharp while what you didn't pick fades */
.ui-rct__card:focus-visible { outline: 2px solid var(--ui-rct-focus); outline-offset: 2px; opacity: 1; }
.ui-rct__card-top { display: flex; position: relative; align-items: center; gap: 7px; min-width: 0; height: 18px; }
/* The tool's mark on a small white tile */
.ui-rct__tile { display: grid; flex: none; place-items: center; width: 18px; height: 18px; border-radius: 5px; background: var(--ui-rct-card); box-shadow: var(--ui-rct-shadow); transition: filter 300ms ease, opacity 300ms ease; }
.ui-rct__tile > svg { width: 11px; height: 11px; }
.ui-rct__card[data-status="ruled-out"] .ui-rct__tile { filter: grayscale(1); opacity: 0.6; }
/* The files: a quiet chip, the folder icon of Agent Checkpoints' kind */
.ui-rct__files { display: flex; align-items: center; gap: 4px; min-width: 0; height: 18px; }
.ui-rct__file { display: inline-flex; align-items: center; gap: 4px; min-width: 0; height: 18px; padding: 0 6px 0 5px; border-radius: calc(var(--aui-radius-sm, 7px) - 2px); background: var(--ui-rct-fill); font-size: 11px; line-height: 16px; color: var(--ui-rct-text); }
.ui-rct__file svg { color: var(--ui-rct-muted); }
.ui-rct__file-name { overflow: hidden; white-space: nowrap; text-overflow: ellipsis; }
.ui-rct__file-more { flex: none; font-size: 11px; line-height: 16px; color: var(--ui-rct-muted); font-variant-numeric: tabular-nums; }
.ui-rct__glyph { display: grid; flex: none; place-items: center; width: 10px; height: 16px; color: var(--ui-rct-muted); }
.ui-rct__card[data-status="confirmed"] .ui-rct__glyph { color: var(--ui-rct-danger-fg); }
.ui-rct__card[data-root] .ui-rct__glyph { color: var(--ui-rct-danger-fg); }
.ui-rct__name { display: -webkit-box; min-width: 0; overflow: hidden; font-size: 13px; font-weight: 500; line-height: 18px; color: var(--ui-rct-ink); overflow-wrap: anywhere; -webkit-line-clamp: 1; -webkit-box-orient: vertical; transition: color 300ms ease; }
.ui-rct__card[data-root] .ui-rct__name { color: var(--ui-rct-strong); }
/* While the agent checks it, a light shimmer runs over the title */
.ui-rct__card[data-status="checking"] .ui-rct__name {
  background: linear-gradient(90deg, var(--ui-rct-ink) 0 40%, var(--ui-rct-shine) 50%, var(--ui-rct-ink) 60% 100%) 0 0 / 250% 100%;
  -webkit-background-clip: text;
  background-clip: text;
  color: transparent;
  animation: ui-rct-shine 900ms linear infinite;
}
.ui-rct__meta { display: flex; align-items: center; gap: 5px; min-width: 0; height: 22px; padding: 3px 6px 0 7px; }
.ui-rct__state { overflow: hidden; font-size: 11px; line-height: 16px; color: var(--ui-rct-muted); white-space: nowrap; text-overflow: ellipsis; font-variant-numeric: tabular-nums; }
.ui-rct__state[data-status="open"] { color: var(--ui-rct-faint); }
.ui-rct__state--live { margin-left: auto; }
.ui-rct__detail { flex: 1; min-width: 0; overflow: hidden; font-size: 11px; line-height: 16px; color: var(--ui-rct-muted); white-space: nowrap; text-overflow: ellipsis; }
.ui-rct__badge { display: inline-flex; flex: none; align-items: center; height: 16px; padding: 0 5px; border-radius: calc(var(--aui-radius-sm, 7px) - 3px); font-size: 10.5px; font-weight: 500; line-height: 16px; white-space: nowrap; animation: ui-rct-pop 260ms var(--ui-rct-ease) both; }
.ui-rct__badge[data-kind="failed"] { background: var(--ui-rct-danger-bg); color: var(--ui-rct-danger-fg); animation: none; }
.ui-rct__badge[data-kind="root"] { background: var(--ui-rct-danger-bg); color: var(--ui-rct-danger-fg); }
.ui-rct__badge[data-kind="found"] { margin-left: auto; background: var(--ui-rct-brand-bg); color: var(--ui-rct-brand-fg); animation-delay: 700ms; }

/* Narrow: an indented list – a line runs down beside every level */
.ui-rct[data-narrow] .ui-rct__sum { flex: 0 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; }
.ui-rct[data-narrow] .ui-rct__live:not([data-on]) { display: none; }
.ui-rct[data-narrow] .ui-rct__live:not([data-on]) + .ui-rct__sum { margin-left: auto; }
.ui-rct[data-narrow] .ui-rct__tree { display: grid; gap: 6px; }
.ui-rct[data-narrow] .ui-rct__card { position: relative; height: auto; margin-left: calc(var(--ui-rct-depth) * 18px); }
.ui-rct[data-narrow] .ui-rct__card[data-path]:not([data-root])::before { border-color: var(--ui-rct-path); }
.ui-rct[data-narrow] .ui-rct__name { -webkit-line-clamp: 1; }
.ui-rct[data-narrow] .ui-rct__card-top { height: auto; }
.ui-rct[data-narrow] .ui-rct__card-in { gap: 4px; }
.ui-rct[data-narrow] .ui-rct__files:empty { display: none; }
.ui-rct__gate--inline { position: static; flex: none; margin-left: auto; transform: none; }

/* ----- The evidence under the tree ----- */
/* The same gray layer: the name on it, the evidence on a white card, the actions under it */
.ui-rct__panel { margin-top: 18px; overflow: hidden; border-radius: calc(var(--aui-radius-lg, 16px) - 2px); background: var(--ui-rct-tray); transition: height 280ms var(--ui-rct-ease); }
.ui-rct__panel-in { display: grid; gap: 4px; padding: 4px; animation: ui-rct-fade 220ms ease both; }
.ui-rct__panel:is([data-status="confirmed"], [data-status="failed"]) .ui-rct__glyph { color: var(--ui-rct-danger-fg); }
.ui-rct__panel-head { display: flex; align-items: center; gap: 6px; min-width: 0; padding: 6px 8px 4px; }
.ui-rct__panel-card { display: grid; gap: 8px; min-width: 0; padding: 10px 12px; border-radius: calc(var(--aui-radius-lg, 16px) - 6px); background: var(--aui-surface, var(--ui-rct-card)); box-shadow: var(--aui-shadow-card, var(--ui-rct-shadow)); }
.ui-rct__panel-head { align-items: flex-start; }
.ui-rct__panel-head > :is(.ui-rct__tile, .ui-rct__glyph) { margin-top: 1px; }
.ui-rct__panel-name { flex: 0 1 auto; min-width: 0; font-weight: 500; line-height: 20px; color: var(--ui-rct-strong); overflow-wrap: anywhere; }
.ui-rct__panel-meta { flex: none; margin-left: auto; padding-top: 2px; font-size: 12px; line-height: 16px; color: var(--ui-rct-muted); font-variant-numeric: tabular-nums; }
.ui-rct__verdict { font-size: 12.5px; line-height: 18px; color: var(--ui-rct-text); overflow-wrap: anywhere; }
.ui-rct__verdict--quiet { color: var(--ui-rct-muted); }
.ui-rct__panel-files { display: flex; flex-wrap: wrap; gap: 4px; min-width: 0; margin: 0; padding: 0; list-style: none; }
.ui-rct__panel-files .ui-rct__file { max-width: 100%; }
.ui-rct__evidence { display: grid; gap: 4px; min-width: 0; }
.ui-rct__label { display: flex; gap: 6px; font-size: 10px; font-weight: 500; line-height: 16px; letter-spacing: 0.5px; text-transform: uppercase; color: var(--ui-rct-muted); }
.ui-rct__source { overflow: hidden; letter-spacing: 0; text-transform: none; color: var(--ui-rct-faint); white-space: nowrap; text-overflow: ellipsis; }
.ui-rct__code { max-height: 112px; margin: 0; padding: 8px 10px; overflow: auto; border-radius: calc(var(--aui-radius, 10px) - 3px); background: var(--ui-rct-well); box-shadow: inset 0 0 0 1px var(--ui-rct-line); font-family: var(--ui-rct-mono); font-size: 11.5px; line-height: 17px; color: var(--ui-rct-ink); white-space: pre-wrap; overflow-wrap: anywhere; scrollbar-width: thin; }
.ui-rct__actions { display: flex; justify-content: flex-end; gap: 6px; padding: 2px 0 0; }
.ui-rct__btn { display: inline-flex; align-items: center; height: 24px; padding: 0 8px; border-radius: calc(var(--aui-radius-sm, 7px) - 1px); background: var(--aui-surface, var(--ui-rct-card)); box-shadow: var(--aui-shadow-card, var(--ui-rct-shadow)); font-size: 12px; font-weight: 500; color: var(--ui-rct-ink); transition: background-color 160ms ease, opacity 160ms ease; }
.ui-rct__btn:hover { background: var(--ui-rct-well); }
.ui-rct__btn--primary { background: var(--ui-rct-solid); box-shadow: none; color: var(--ui-rct-on-solid); }
.ui-rct__btn--primary:hover { background: var(--ui-rct-solid); opacity: 0.88; }
.ui-rct__btn:active { transform: scale(0.97); }

.ui-rct__spin { animation: ui-rct-spin 900ms linear infinite; }

@media (pointer: coarse) {
  .ui-rct__btn { height: 32px; padding: 0 10px; }
}

@keyframes ui-rct-draw { from { stroke-dashoffset: 1; } to { stroke-dashoffset: 0; } }
@keyframes ui-rct-pop { from { opacity: 0; scale: 0.9; } }
@keyframes ui-rct-fade { from { opacity: 0; } }
@keyframes ui-rct-spin { to { transform: rotate(360deg); } }
@keyframes ui-rct-shine { from { background-position: 100% 0; } to { background-position: 0 0; } }

@media (prefers-reduced-motion: reduce) {
  .ui-rct *, .ui-rct *::before, .ui-rct *::after { animation: none !important; transition: none !important; }
  .ui-rct__card[data-status="checking"] .ui-rct__name { background: none; color: var(--ui-rct-ink); }
}

/* Dark mode: follows a .dark class or data-theme="dark" on any ancestor, e.g. <html> */
:where(.dark, [data-theme="dark"]) .ui-rct {
  --ui-rct-tray: var(--aui-subtle, #19191c);
  --ui-rct-card: #232326;
  --ui-rct-strong: var(--aui-ink, #ededed);
  --ui-rct-ink: var(--aui-ink, #ededed);
  --ui-rct-text: var(--aui-muted, #a1a1a6);
  --ui-rct-muted: var(--aui-muted, #7c7c82);
  --ui-rct-faint: var(--aui-placeholder, #4a4a50);
  --ui-rct-line: var(--aui-border, #2f2f34);
  --ui-rct-fill: var(--aui-subtle, #2c2c30);
  --ui-rct-well: var(--aui-subtle, #28282b);
  --ui-rct-rail: #3a3a40;
  --ui-rct-path: var(--aui-blue, #0190fe);
  --ui-rct-brand-bg: #1b2b4a;
  --ui-rct-brand-fg: #8ab4ff;
  --ui-rct-danger-bg: #3b1c14;
  --ui-rct-danger-fg: var(--aui-danger, #ff8a7a);
  --ui-rct-focus: var(--aui-focus, rgba(77, 141, 255, 0.8));
  --ui-rct-solid: var(--aui-primary, #ededed);
  --ui-rct-on-solid: var(--aui-on-primary, #141416);
  --ui-rct-shine: rgba(255, 255, 255, 0.35);
  --ui-rct-shadow: 0 0 0 1px var(--ui-rct-line), 0 1px 2px rgba(0, 0, 0, 0.3);
  --ui-rct-shadow-hover: 0 0 0 1px #3a3a40, 0 2px 6px -2px rgba(0, 0, 0, 0.5);
  --ui-rct-shadow-off: 0 0 0 1px var(--ui-rct-line), 0 1px 2px rgba(0, 0, 0, 0);
}
`;
