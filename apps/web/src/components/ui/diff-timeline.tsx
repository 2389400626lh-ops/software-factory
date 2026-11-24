"use client";

/*
 * affectUI Pro – licensed under https://www.affectui.com/license, not under this project's open-source license. Don't copy it out of this project.
 */
import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent, type PointerEvent as ReactPointerEvent } from "react";

/*
 * Diff Timeline – what an agent changed in a pull request, edit by edit, in a single self-contained file.
 *   · on top, the run as a chart: lines added and lines removed, both counted up from zero and laid over each other,
 *     each with a soft tint below it, and the net as a quiet dashed line
 *   · below, one row per file as the agent reaches it: a glyph tinted by file type, the name, its own diff bar – one
 *     piece per edit, green for added and red for removed lines – and the counts; a soft wash glides to the file
 *     being edited now
 *   · hover or use the arrow keys: the nearest edit opens with the totals at that moment, what it changed and the
 *     lines it touched; the other files fade back
 * Classic style: a gray tray holds two white panels – the chart on top, the files below – and the legend sits on the
 * tray. While the agent works (`live`), its mark twinkles and the line ends glow where it's writing now.
 */

export type DiffLine = { kind: "add" | "del" | "ctx"; text: string };

export type DiffEdit = {
  /** Seconds after the run started */
  at: number;
  /** Path of the file, e.g. "components/hero.tsx" */
  file: string;
  added: number;
  removed: number;
  /** A few changed lines for the tooltip – optional */
  diff?: DiffLine[];
};

export type DiffTimelineProps = {
  /** The agent that made the edits – its id gives it its own pixel mark */
  agent: { id: string; name: string };
  /** Quiet text after the name, e.g. "PR #214" */
  context?: string;
  /** Every edit of the run – the chart's scale comes from all of them, so it never jumps while the run plays */
  edits: DiffEdit[];
  /** Seconds since the run started – edits after it stay hidden (default: the whole run) */
  elapsed?: number;
  /** Still writing: the mark twinkles, the line ends glow and the status names the file it's on */
  live?: boolean;
  /** Length of the time axis in seconds (default: the run rounded up to a full minute) */
  duration?: number;
  /** Rows shown before the file list scrolls (default 7) – the card keeps one height however many files the run touches */
  maxRows?: number;
  className?: string;
};

const clamp = (v: number, a: number, b: number) => Math.min(b, Math.max(a, v));
const clock = (s: number) => {
  const t = Math.max(0, Math.round(s));
  return `${Math.floor(t / 60)}:${String(t % 60).padStart(2, "0")}`;
};
const signed = (n: number, sign: "+" | "−") => `${sign}${n.toLocaleString("en-US")}`;
/** Counts on narrow cards: 4,824 → 4.8k */
const brief = (n: number, sign: "+" | "−") => (n >= 1000 ? `${sign}${+(n / 1000).toFixed(n >= 10_000 ? 0 : 1)}k` : `${sign}${n}`);
/** Axis labels stay short: 12,500 → 12.5k */
const short = (n: number, k = false) => (n >= 10_000 || (k && n > 0) ? `${+(n / 1000).toFixed(n >= 100_000 ? 0 : 1)}k` : n.toLocaleString("en-US"));
/** A round step for the time axis – at most six labels, whether the run takes a minute or an afternoon */
const timeStep = (end: number) => [15, 30, 60, 120, 300, 600, 900, 1800, 3600, 7200].find((s) => end / s <= 6) ?? 14400;
const split = (path: string) => {
  const i = path.lastIndexOf("/");
  return { dir: i >= 0 ? path.slice(0, i + 1) : "", name: path.slice(i + 1) };
};
/** A round step for the y axis, so three or four gridlines cover the biggest total with a little room */
const niceScale = (max: number) => {
  // Whole lines only, and a little scale even before the first edit
  const want = Math.max(30, max) * 1.04;
  const mag = Math.max(1, 10 ** Math.floor(Math.log10(want / 4)));
  for (const m of [1, 2, 2.5, 5, 10]) {
    const step = m * mag;
    const rows = Math.ceil(want / step);
    if (rows <= 4) return { step, rows: Math.max(3, rows) };
  }
  return { step: 10 * mag, rows: 4 };
};
const smoothstep = (t: number) => (t <= 0 ? 0 : t >= 1 ? 1 : t * t * (3 - 2 * t));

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
    <span className="ui-dtl__mark" data-busy={busy ? "" : undefined} aria-hidden="true">
      {pattern(id).map((on, i) => (
        <i key={i} data-on={on ? "" : undefined} style={{ animationDelay: `${WAVE[i]}ms` }} />
      ))}
    </span>
  );
}

const TIP_W = 236;

const kindOf = (e: DiffEdit) => (e.added + e.removed === 0 ? "bin" : e.added >= e.removed ? "add" : "del");

/* File glyphs: the two-tone ones from the App Shell – a soft page, a solid corner and a mark for the type, colored by type */
type GlyphType = "doc" | "sheet" | "code" | "image" | "folder";
const typeOf = (file: string): GlyphType => {
  const name = file.slice(file.lastIndexOf("/") + 1);
  const ext = name.includes(".") ? name.slice(name.lastIndexOf(".") + 1).toLowerCase() : "";
  if (!ext) return "folder";
  if (["csv", "xls", "xlsx", "ods", "tsv"].includes(ext)) return "sheet";
  if (["png", "jpg", "jpeg", "gif", "webp", "svg", "avif", "ico"].includes(ext)) return "image";
  if (["json", "yaml", "yml", "js", "ts", "tsx", "jsx", "mjs", "py", "sh", "toml", "sql", "css", "scss", "html"].includes(ext)) return "code";
  return "doc";
};
const PAGE = "M3.3 1h3.9L10 3.8v6.4c0 .72-.58 1.3-1.3 1.3H3.3c-.72 0-1.3-.58-1.3-1.3V2.3C2 1.58 2.58 1 3.3 1Z";
const CORNER = "M7.2 1v1.8c0 .55.45 1 1 1H10Z";
function FileGlyph({ file }: { file: string }) {
  const type = typeOf(file);
  return (
    <svg className="ui-dtl__glyph" data-type={type} width="14" height="14" viewBox="0 0 12 12" fill="none" aria-hidden="true">
      {type === "folder" ? (
        <>
          <path d="M1.4 3.1c0-.72.58-1.3 1.3-1.3h1.72c.38 0 .73.19.94.5l.6.9h3.34c.72 0 1.3.58 1.3 1.3V6H1.4Z" fill="currentColor" />
          <path d="M1 6.95C.86 6.3 1.36 5.7 2.02 5.7h7.96c.66 0 1.16.6 1.02 1.25l-.5 2.4a1.3 1.3 0 0 1-1.27 1.05H2.77A1.3 1.3 0 0 1 1.5 9.35Z" fill="currentColor" opacity="0.45" />
        </>
      ) : (
        <>
          <path d={PAGE} fill="currentColor" opacity="0.45" />
          <path d={CORNER} fill="currentColor" />
          {type === "sheet" ? (
            <>
              <rect x="3.4" y="5.6" width="2.3" height="1.6" rx="0.4" fill="currentColor" />
              <rect x="6.3" y="5.6" width="2.3" height="1.6" rx="0.4" fill="currentColor" />
              <rect x="3.4" y="7.8" width="2.3" height="1.6" rx="0.4" fill="currentColor" />
              <rect x="6.3" y="7.8" width="2.3" height="1.6" rx="0.4" fill="currentColor" />
            </>
          ) : (
            <path d="M4 6.6h4M4 8.6h2.6" stroke="currentColor" strokeWidth="1.1" strokeLinecap="round" />
          )}
        </>
      )}
    </svg>
  );
}

export function DiffTimeline({ agent, context, edits, elapsed, live = false, duration, maxRows = 7, className }: DiffTimelineProps) {
  const uid = useId().replace(/[^a-zA-Z0-9_-]/g, "");
  const all = useMemo(() => [...edits].sort((a, b) => a.at - b.at), [edits]);
  const last = all.length ? all[all.length - 1].at : 0;
  const now = elapsed ?? last;
  const shown = useMemo(() => all.filter((e) => e.at <= now), [all, now]);

  // Fixed scales from the whole run – nothing rescales while it plays
  const end = duration ?? Math.max(60, Math.ceil((last * 1.04 + 1) / 60) * 60);
  const ramp = end * 0.03;
  const peak = useMemo(() => {
    let a = 0;
    let r = 0;
    for (const e of all) {
      a += e.added;
      r += e.removed;
    }
    return Math.max(a, r);
  }, [all]);
  const { step, rows } = niceScale(peak);
  const top = step * rows;
  const levels = Array.from({ length: rows + 1 }, (_, k) => rows - k);

  // One row per file, in the order the run first touches them – every row is there from the start
  const files = useMemo(() => [...new Set(all.map((e) => e.file))], [all]);
  // The longest bar belongs to the file with the most changed lines over the whole run – a fixed scale too
  const fileMax = useMemo(() => {
    const sum = new Map<string, number>();
    for (const e of all) sum.set(e.file, (sum.get(e.file) ?? 0) + e.added + e.removed);
    return Math.max(1, ...sum.values());
  }, [all]);
  const [hoverFile, setHoverFile] = useState<string | null>(null);
  // The count column fits the longest count the run will reach – sized once, so nothing shifts while it plays
  const countCh = useMemo(() => {
    const sum = new Map<string, [number, number]>();
    for (const e of all) {
      const v = sum.get(e.file) ?? [0, 0];
      sum.set(e.file, [v[0] + e.added, v[1] + e.removed]);
    }
    const width = (fmt: typeof signed) => Math.max(6, ...[...sum.values()].map(([a, r]) => (a + r === 0 ? 6 : fmt(a, "+").length + fmt(r, "−").length + 1)));
    return { full: width(signed), brief: width(brief) };
  }, [all]);

  const totals = useMemo(() => {
    let added = 0;
    let removed = 0;
    for (const e of shown) {
      added += e.added;
      removed += e.removed;
    }
    return { added, removed, files: new Set(shown.map((e) => e.file)).size };
  }, [shown]);

  /* ---------- Size ---------- */
  const chart = useRef<HTMLDivElement>(null);
  const [size, setSize] = useState({ w: 0, h: 0 });
  useLayoutEffect(() => {
    const el = chart.current;
    if (!el) return;
    const measure = () => setSize({ w: el.clientWidth, h: el.clientHeight });
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  const X = (t: number) => (clamp(t, 0, end) / end) * size.w;
  const Y = (v: number) => size.h * (1 - clamp(v, 0, top) / top);
  const pct = (t: number) => `${(clamp(t, 0, end) / end) * 100}%`;

  /** The running totals at second `t` – every edit climbs in over a short ramp, so the steps get soft corners */
  const valueAt = (t: number) => {
    let a = 0;
    let r = 0;
    for (const e of shown) {
      if (e.at > t) break;
      const k = smoothstep((t - e.at) / ramp);
      a += e.added * k;
      r += e.removed * k;
    }
    return { a, r };
  };

  const head = clamp(now, 0, end);
  const lines = useMemo(() => {
    if (!size.w) return { add: "", del: "", net: "" };
    const hx = X(head);
    const xs: number[] = [];
    for (let x = 0; x < hx; x += 2) xs.push(x);
    xs.push(hx);
    const add: string[] = [];
    const del: string[] = [];
    const net: string[] = [];
    xs.forEach((x, i) => {
      const { a, r } = valueAt((x / size.w) * end);
      const c = i ? "L" : "M";
      add.push(`${c}${x.toFixed(1)} ${Y(a).toFixed(1)}`);
      del.push(`${c}${x.toFixed(1)} ${Y(r).toFixed(1)}`);
      net.push(`${c}${x.toFixed(1)} ${Y(a - r).toFixed(1)}`);
    });
    return { add: add.join(""), del: del.join(""), net: net.join("") };
  }, [shown, head, size.w, size.h, end, top]); // eslint-disable-line react-hooks/exhaustive-deps
  const area = (line: string) => (line ? `${line}L${X(head).toFixed(1)} ${size.h}L0 ${size.h}Z` : "");
  const atHead = valueAt(head);

  /* ---------- Hover and keys: the nearest edit opens ---------- */
  const [active, setActive] = useState<number | null>(null);
  const cur = active !== null && active < shown.length ? active : null;
  const nearest = (clientX: number, box: DOMRect) => {
    if (!shown.length) return null;
    const t = ((clientX - box.left) / box.width) * end;
    let best = 0;
    for (let i = 1; i < shown.length; i++) if (Math.abs(shown[i].at - t) < Math.abs(shown[best].at - t)) best = i;
    return best;
  };
  const onPointer = (e: ReactPointerEvent<HTMLDivElement>) => {
    const box = chart.current?.getBoundingClientRect();
    if (box) setActive(nearest(e.clientX, box));
  };
  const onKey = (e: KeyboardEvent<HTMLDivElement>) => {
    if (!shown.length) return;
    const n = shown.length;
    const from = cur ?? n;
    const next =
      e.key === "ArrowRight" ? Math.min(n - 1, cur === null ? n - 1 : from + 1)
      : e.key === "ArrowLeft" ? Math.max(0, from - 1)
      : e.key === "Home" ? 0
      : e.key === "End" ? n - 1
      : e.key === "Escape" ? null
      : undefined;
    if (next === undefined) return;
    e.preventDefault();
    setActive(next);
  };

  const edit = cur !== null ? shown[cur] : null;
  // The guide sits where the edit has fully landed, so the dots meet the top of its step
  const tAt = edit ? Math.min(edit.at + ramp, head) : 0;
  const vAt = edit ? valueAt(tAt) : null;
  const gx = edit ? X(tAt) : 0;
  const flip = gx > size.w / 2;
  const tipLeft = edit ? clamp(flip ? gx - 14 - TIP_W : gx + 14, -36, Math.max(-36, size.w - TIP_W)) : 0;

  const lastEdit = shown[shown.length - 1];
  const editing = live && lastEdit ? split(lastEdit.file) : null;
  const editingIndex = live && lastEdit ? files.indexOf(lastEdit.file) : -1;
  const scroller = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = scroller.current;
    if (!el || editingIndex < 0 || el.scrollHeight <= el.clientHeight) return;
    const row = el.querySelector("li")?.offsetHeight ?? 30;
    const top = editingIndex * row;
    if (top < el.scrollTop || top + row > el.scrollTop + el.clientHeight) {
      const reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
      el.scrollTo({ top: top - el.clientHeight / 2 + row / 2, behavior: reduced ? "auto" : "smooth" });
    }
  }, [editingIndex]);
  const tick = timeStep(end);
  const ticks = Array.from({ length: Math.floor(end / tick) + 1 }, (_, k) => k * tick);
  const net = totals.added - totals.removed;

  return (
    <section className={["ui-dtl", className].filter(Boolean).join(" ")} data-live={live ? "" : undefined}>
      <style href="ui-diff-timeline" precedence="default">
        {css}
      </style>

      <div className="ui-dtl__panel">
      <header className="ui-dtl__head">
        <span className="ui-dtl__tile">
          <AgentMark id={agent.id} busy={live} />
        </span>
        <div className="ui-dtl__heading">
          <h3 className="ui-dtl__title" title={context ? `${agent.name} · ${context}` : agent.name}>
            <span className="ui-dtl__name">{agent.name}</span>
            {context && <span className="ui-dtl__context"> · {context}</span>}
          </h3>
          <p className="ui-dtl__status" aria-live="polite">
            {editing ? (
              <>
                <span className="ui-dtl__editing">Editing</span>
                <span className="ui-dtl__dir">{editing.dir}</span>
                <span className="ui-dtl__file">{editing.name}</span>
              </>
            ) : !shown.length ? (
              live ? "Waiting for the first edit…" : "No edits"
            ) : (
              `Done · ${shown.length} ${shown.length === 1 ? "edit" : "edits"} in ${clock(now)}`
            )}
          </p>
        </div>
        <p className="ui-dtl__totals">
          <span className="ui-dtl__add">{signed(totals.added, "+")}</span>
          <span className="ui-dtl__del">{signed(totals.removed, "−")}</span>
          <span className="ui-dtl__across">
            across {totals.files} {totals.files === 1 ? "file" : "files"}
          </span>
        </p>
      </header>

      <div className="ui-dtl__body">
        <div className="ui-dtl__scale" aria-hidden="true">
          {levels.map((k) => (
            <span key={k} style={{ top: `${((rows - k) / rows) * 100}%` }}>
              {top >= 10_000 ? short(k * step, true) : short(k * step)}
            </span>
          ))}
        </div>

        <div
          className="ui-dtl__main"
          tabIndex={0}
          role="group"
          aria-label={`${agent.name} – lines added and removed over time; use the arrow keys to step through the edits`}
          aria-describedby={`${uid}-tip`}
          data-hover={edit ? "" : undefined}
          onPointerMove={onPointer}
          onPointerDown={onPointer}
          onPointerLeave={() => setActive(null)}
          onFocus={(e) => {
            if (e.currentTarget.matches(":focus-visible") && shown.length) setActive(shown.length - 1);
          }}
          onBlur={() => setActive(null)}
          onKeyDown={onKey}
        >
          <div ref={chart} className="ui-dtl__chart">
            <svg className="ui-dtl__svg" width={size.w} height={size.h} aria-hidden="true">
              <defs>
                <linearGradient id={`${uid}-add`} x1="0" y1="0" x2="0" y2="1">
                  <stop offset="0" className="ui-dtl__stop-add" />
                  <stop offset="1" className="ui-dtl__stop-add" stopOpacity="0" />
                </linearGradient>
                <linearGradient id={`${uid}-del`} x1="0" y1="0" x2="0" y2="1">
                  <stop offset="0" className="ui-dtl__stop-del" />
                  <stop offset="1" className="ui-dtl__stop-del" stopOpacity="0" />
                </linearGradient>
              </defs>
              {levels.filter(Boolean).map((k) => {
                const y = Math.round(Y(k * step)) + 0.5;
                return <line key={k} className="ui-dtl__grid" x1="0" x2={size.w} y1={y} y2={y} />;
              })}
              <line className="ui-dtl__base" x1="0" x2={size.w} y1={size.h - 0.5} y2={size.h - 0.5} />
              <path d={area(lines.add)} fill={`url(#${uid}-add)`} />
              <path d={area(lines.del)} fill={`url(#${uid}-del)`} />
              <path className="ui-dtl__line" data-kind="net" d={lines.net} />
              <path className="ui-dtl__line" data-kind="del" d={lines.del} />
              <path className="ui-dtl__line" data-kind="add" d={lines.add} />
              {live && shown.length > 0 && <line className="ui-dtl__now" x1={X(head)} x2={X(head)} y1="0" y2={size.h} />}
            </svg>

            {/* Where the lines end: dots that glow while the agent writes */}
            {shown.length > 0 && size.w > 0 && !edit && (
              <>
                <span className="ui-dtl__dot" data-kind="net" style={{ left: X(head), top: Y(atHead.a - atHead.r) } as CSSProperties} aria-hidden="true" />
                <span className="ui-dtl__dot" data-kind="del" data-glow={live ? "" : undefined} style={{ left: X(head), top: Y(atHead.r) } as CSSProperties} aria-hidden="true" />
                <span className="ui-dtl__dot" data-kind="add" data-glow={live ? "" : undefined} style={{ left: X(head), top: Y(atHead.a) } as CSSProperties} aria-hidden="true" />
              </>
            )}
            {!shown.length && live && <span className="ui-dtl__dot" data-kind="wait" data-glow="" style={{ left: 0, top: size.h } as CSSProperties} aria-hidden="true" />}

            {hoverFile &&
              shown
                .filter((e) => e.file === hoverFile)
                .map((e, i) => <span key={i} className="ui-dtl__pin" data-kind={kindOf(e)} style={{ left: X(e.at) } as CSSProperties} aria-hidden="true" />)}

            {edit && vAt && (
              <>
                <span className="ui-dtl__dot" data-kind="del" style={{ left: gx, top: Y(vAt.r) } as CSSProperties} aria-hidden="true" />
                <span className="ui-dtl__dot" data-kind="add" style={{ left: gx, top: Y(vAt.a) } as CSSProperties} aria-hidden="true" />
              </>
            )}
          </div>

          <div className="ui-dtl__axis" aria-hidden="true">
            {ticks.map((t) => (
              <span key={t} style={{ left: pct(t) }} data-edge={t === 0 ? "start" : t >= end ? "end" : undefined}>
                {clock(t)}
              </span>
            ))}
          </div>

          {edit && <span className="ui-dtl__guide" style={{ left: gx }} aria-hidden="true" />}

          {/* The edit under the pointer: where, when, what it changed and the running totals */}
          <div id={`${uid}-tip`} className="ui-dtl__tip" data-open={edit ? "" : undefined} style={{ left: tipLeft } as CSSProperties} role="status" aria-live="polite">
            {edit && vAt && (
              <>
                <p className="ui-dtl__tip-head">
                  <span className="ui-dtl__tip-path">
                    <span className="ui-dtl__dir">{split(edit.file).dir}</span>
                    <span className="ui-dtl__file">{split(edit.file).name}</span>
                  </span>
                  <span className="ui-dtl__tip-time">{clock(edit.at)}</span>
                </p>
                <dl className="ui-dtl__tip-rows">
                  <div data-kind="add">
                    <dt>Added</dt>
                    <dd>
                      <b>{Math.round(vAt.a).toLocaleString("en-US")}</b>
                      <span>{signed(edit.added, "+")}</span>
                    </dd>
                  </div>
                  <div data-kind="del">
                    <dt>Removed</dt>
                    <dd>
                      <b>{Math.round(vAt.r).toLocaleString("en-US")}</b>
                      <span>{signed(edit.removed, "−")}</span>
                    </dd>
                  </div>
                </dl>
                {edit.added + edit.removed === 0 ? (
                  <p className="ui-dtl__tip-note">Binary file changed</p>
                ) : (
                  edit.diff && edit.diff.length > 0 && (
                    <pre className="ui-dtl__diff" aria-label="Changed lines">
                      {edit.diff.slice(0, 4).map((l, i) => (
                        <code key={i} data-kind={l.kind}>
                          <span aria-hidden="true">{l.kind === "add" ? "+" : l.kind === "del" ? "−" : " "}</span>
                          {l.text}
                        </code>
                      ))}
                    </pre>
                  )
                )}
              </>
            )}
          </div>
        </div>
      </div>

      </div>

      {/* One row per file, in the order the agent first touches it: a glyph, the name, its own diff bar – one piece
          per edit – and the counts. Rows wait in place, so nothing below them moves when one arrives */}
      <div className="ui-dtl__files ui-dtl__panel" data-hover={edit || hoverFile ? "" : undefined} style={{ ["--ui-dtl-rows" as string]: Math.max(1, Math.min(files.length, maxRows)), ["--ui-dtl-count" as string]: `${countCh.full}ch`, ["--ui-dtl-count-brief" as string]: `${countCh.brief}ch` } as CSSProperties}>
        <div
          ref={scroller}
          className="ui-dtl__scroll"
          data-more={files.length > maxRows ? "" : undefined}
          tabIndex={files.length > maxRows ? 0 : undefined}
          role={files.length > maxRows ? "region" : undefined}
          aria-label={files.length > maxRows ? `Files, ${files.length}` : undefined}
        >
        {editingIndex >= 0 && <span className="ui-dtl__current" style={{ transform: `translateY(${editingIndex * 100}%)` }} aria-hidden="true" />}
        {files.length === 0 && <p className="ui-dtl__none">{live ? "Files show up here as the agent edits them" : "No files changed"}</p>}
        <ul aria-label="Files">
          {files.map((f) => {
            const mine = shown.filter((e) => e.file === f);
            if (!mine.length) return <li key={f} className="ui-dtl__row" aria-hidden="true" />;
            const add = mine.reduce((n, e) => n + e.added, 0);
            const del = mine.reduce((n, e) => n + e.removed, 0);
            const { dir, name } = split(f);
            const on = (edit && edit.file === f) || hoverFile === f;
            return (
              <li
                key={f}
                className="ui-dtl__row"
                data-in=""
                data-on={on ? "" : undefined}
                data-now={live && lastEdit?.file === f ? "" : undefined}
                onPointerEnter={() => setHoverFile(f)}
                onPointerLeave={() => setHoverFile(null)}
              >
                <FileGlyph file={f} />
                <span className="ui-dtl__path" title={f}>
                  <span className="ui-dtl__dir">{dir}</span>
                  <span className="ui-dtl__file">{name}</span>
                </span>
                <span className="ui-dtl__track" aria-hidden="true">
                  <span className="ui-dtl__bar" style={{ width: `${(Math.max(add + del, 1) / fileMax) * 100}%` }}>
                    {mine.map((e, i) =>
                      e.added + e.removed === 0 ? (
                        <i key={i} className="ui-dtl__piece" data-kind="bin" data-on={edit === e ? "" : undefined} style={{ flexGrow: 0 }} />
                      ) : (
                        <span key={i} className="ui-dtl__edit" data-on={edit === e ? "" : undefined} style={{ flexGrow: e.added + e.removed }}>
                          {e.added > 0 && <i className="ui-dtl__piece" data-kind="add" style={{ flexGrow: e.added }} />}
                          {e.removed > 0 && <i className="ui-dtl__piece" data-kind="del" style={{ flexGrow: e.removed }} />}
                        </span>
                      ),
                    )}
                  </span>
                </span>
                <span className="ui-dtl__count">
                  {add + del === 0 ? (
                    <span className="ui-dtl__bin">binary</span>
                  ) : (
                    <>
                      <span data-kind="add" data-zero={add ? undefined : ""}>
                        <span className="ui-dtl__full">{signed(add, "+")}</span>
                        <span className="ui-dtl__brief">{brief(add, "+")}</span>
                      </span>
                      <span data-kind="del" data-zero={del ? undefined : ""}>
                        <span className="ui-dtl__full">{signed(del, "−")}</span>
                        <span className="ui-dtl__brief">{brief(del, "−")}</span>
                      </span>
                    </>
                  )}
                </span>
              </li>
            );
          })}
        </ul>
        </div>
      </div>

      <footer className="ui-dtl__foot">
        <span className="ui-dtl__key" data-kind="add">Added</span>
        <span className="ui-dtl__key" data-kind="del">Removed</span>
        <span className="ui-dtl__key" data-kind="net">
          Net <b>{net >= 0 ? signed(net, "+") : signed(-net, "−")}</b>
        </span>
      </footer>
    </section>
  );
}

const css = /* css */ `
.ui-dtl {
  /* Every color is a design system token (--aui-*, see the Design System page); the fallbacks are the classic values */
  --ui-dtl-tray: var(--aui-subtle, #f0f0f0);
  --ui-dtl-card: var(--aui-surface, #ffffff);
  --ui-dtl-pop: var(--aui-overlay, #ffffff);
  --ui-dtl-ink: var(--aui-ink, #171717);
  --ui-dtl-muted: var(--aui-muted, #8f8f8f);
  --ui-dtl-faint: var(--aui-placeholder, #b5b5b5);
  --ui-dtl-line: var(--aui-border, #e6e6e8);
  --ui-dtl-hair: var(--aui-border-strong, #d4d4d8);
  --ui-dtl-subtle: var(--aui-subtle, #f0f0f0);
  --ui-dtl-add: var(--aui-green, #5fc88a);
  --ui-dtl-add-ink: var(--aui-success, #1e8a4f);
  --ui-dtl-add-bg: var(--aui-success-soft, rgba(95, 200, 138, 0.14));
  --ui-dtl-del: var(--aui-red, #f04438);
  --ui-dtl-del-ink: var(--aui-danger, #c4320a);
  --ui-dtl-del-bg: var(--aui-danger-soft, rgba(240, 68, 56, 0.1));
  --ui-dtl-blue: var(--aui-blue, #0190fe);
  --ui-dtl-pink: var(--aui-pink, #ee3e9e);
  --ui-dtl-green: var(--ui-dtl-add);
  --ui-dtl-amber: var(--aui-amber, #e8b000);
  /* The agent mark keeps the one agent blue the library uses for it everywhere */
  --ui-dtl-mark: rgba(0, 96, 226, 0.78);
  --ui-dtl-focus: var(--aui-focus, rgba(0, 96, 226, 0.7));
  --ui-dtl-shadow: var(--aui-shadow-card, 0 0 0 1px #ececec, 0 1px 2px rgba(0, 0, 0, 0.04));
  --ui-dtl-shadow-pop: var(--aui-shadow-popover, 0 0 0 1px rgba(0, 0, 0, 0.06), 0 18px 40px -12px rgba(0, 0, 0, 0.18), 0 4px 12px -4px rgba(0, 0, 0, 0.06));
  --ui-dtl-ease: var(--aui-ease, cubic-bezier(0.22, 1, 0.36, 1));
  --ui-dtl-mono: var(--aui-font-mono, ui-monospace, "SF Mono", Menlo, monospace);
  /* Derived from the tokens: tints for the areas under the lines, the net line and the bars */
  --ui-dtl-add-fill: color-mix(in srgb, var(--ui-dtl-add) 22%, transparent);
  --ui-dtl-del-fill: color-mix(in srgb, var(--ui-dtl-del) 16%, transparent);
  --ui-dtl-net: var(--ui-dtl-faint);
  --ui-dtl-scale: 40px;
  --ui-dtl-row: 32px;
  box-sizing: border-box;
  width: 100%;
  min-width: 0;
  padding: 4px;
  border-radius: calc(var(--aui-radius-lg, 16px) + 4px);
  background: var(--ui-dtl-tray);
  container: ui-dtl / inline-size;
  font-family: var(--aui-font, "Inter", "InterVariable", ui-sans-serif, system-ui, -apple-system, "Segoe UI", Roboto, sans-serif);
  font-size: 14px;
  line-height: 20px;
  letter-spacing: -0.006em;
  color: var(--ui-dtl-ink);
  font-variant-numeric: tabular-nums;
  -webkit-font-smoothing: antialiased;
}
:where(.dark, [data-theme="dark"]) .ui-dtl {
  --ui-dtl-tray: var(--aui-subtle, #111113);
  --ui-dtl-card: var(--aui-surface, #19191b);
  --ui-dtl-pop: var(--aui-overlay, #19191b);
  --ui-dtl-ink: var(--aui-ink, #ededed);
  --ui-dtl-muted: var(--aui-muted, #8b8b92);
  --ui-dtl-faint: var(--aui-placeholder, #5c5c63);
  --ui-dtl-line: var(--aui-border, #2a2a2e);
  --ui-dtl-hair: var(--aui-border-strong, #3a3a40);
  --ui-dtl-subtle: var(--aui-subtle, #111113);
  --ui-dtl-add: var(--aui-green, #7dcf9f);
  --ui-dtl-add-ink: var(--aui-success, #7dcf9f);
  --ui-dtl-add-bg: var(--aui-success-soft, rgba(125, 207, 159, 0.14));
  --ui-dtl-del: var(--aui-red, #ff6b5f);
  --ui-dtl-del-ink: var(--aui-danger, #ff8a7a);
  --ui-dtl-del-bg: var(--aui-danger-soft, rgba(255, 107, 95, 0.14));
  --ui-dtl-blue: var(--aui-blue, #4fb0fe);
  --ui-dtl-pink: var(--aui-pink, #f06db5);
  --ui-dtl-amber: var(--aui-amber, #e6c24d);
  --ui-dtl-mark: rgba(77, 141, 255, 0.85);
  --ui-dtl-focus: var(--aui-focus, rgba(77, 141, 255, 0.8));
  --ui-dtl-shadow: var(--aui-shadow-card, 0 0 0 1px #2a2a2e, 0 1px 2px rgba(0, 0, 0, 0.2));
  --ui-dtl-shadow-pop: var(--aui-shadow-popover, 0 0 0 1px rgba(255, 255, 255, 0.06), 0 18px 40px -12px rgba(0, 0, 0, 0.6));
  --ui-dtl-add-fill: color-mix(in srgb, var(--ui-dtl-add) 22%, transparent);
  --ui-dtl-del-fill: color-mix(in srgb, var(--ui-dtl-del) 18%, transparent);
}
.ui-dtl *, .ui-dtl *::before, .ui-dtl *::after { box-sizing: border-box; }
:where(.ui-dtl) :where(h3, p, ul, dl, dd, pre) { margin: 0; padding: 0; }

/* ----- The two white panels on the gray tray ----- */
.ui-dtl__panel { position: relative; border-radius: var(--aui-radius-lg, 16px); background: var(--ui-dtl-card); box-shadow: var(--ui-dtl-shadow); }
.ui-dtl__panel + .ui-dtl__panel { margin-top: 4px; }

/* ----- Head: who, what it's doing, and the totals ----- */
.ui-dtl__head { display: flex; align-items: center; gap: 10px; padding: 16px 16px 0; }
.ui-dtl__tile { display: grid; flex: none; place-items: center; width: 16px; height: 32px; }
.ui-dtl__heading { flex: 1; min-width: 0; }
.ui-dtl__title { overflow: hidden; font-size: 14px; font-weight: 600; line-height: 20px; white-space: nowrap; text-overflow: ellipsis; }
.ui-dtl__name { color: var(--ui-dtl-ink); }
.ui-dtl__context { font-weight: 400; color: var(--ui-dtl-muted); }
/* The status keeps its one line, whatever file the agent is on */
.ui-dtl__status { overflow: hidden; font-size: 12.5px; line-height: 18px; color: var(--ui-dtl-muted); white-space: nowrap; text-overflow: ellipsis; }
.ui-dtl__dir { color: var(--ui-dtl-faint); }
/* Long paths: the folder gives way first, the file name stays whole as long as it can */
.ui-dtl__status, .ui-dtl__path, .ui-dtl__tip-path { display: flex; min-width: 0; }
.ui-dtl__editing { flex: none; margin-right: 0.3em; }
:is(.ui-dtl__status, .ui-dtl__path, .ui-dtl__tip-path) > .ui-dtl__dir { flex: 0 1000 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
:is(.ui-dtl__status, .ui-dtl__path, .ui-dtl__tip-path) > .ui-dtl__file { flex: 0 1 auto; min-width: 2em; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
:is(.ui-dtl__status, .ui-dtl__path, .ui-dtl__tip-path) > .ui-dtl__dir:not(:empty) { min-width: 1.5em; }
.ui-dtl__file { color: var(--ui-dtl-ink); }
.ui-dtl__totals { display: flex; flex: none; align-items: center; gap: 6px; font-size: 12.5px; line-height: 16px; color: var(--ui-dtl-muted); white-space: nowrap; }
.ui-dtl__add, .ui-dtl__del { display: inline-flex; align-items: center; height: 22px; padding: 0 8px; border-radius: 999px; font-weight: 600; }
.ui-dtl__add { background: var(--ui-dtl-add-bg); color: var(--ui-dtl-add-ink); }
.ui-dtl__del { background: var(--ui-dtl-del-bg); color: var(--ui-dtl-del-ink); }
.ui-dtl__across { margin-left: 2px; }

/* ----- Body: the y scale on the left; chart, files and time share the rest ----- */
.ui-dtl__body { display: grid; grid-template-columns: var(--ui-dtl-scale) minmax(0, 1fr); padding: 22px 16px 4px 0; }
.ui-dtl__scale { position: relative; height: 156px; }
.ui-dtl__scale > span { position: absolute; right: 10px; margin-top: -8px; font-size: 11px; line-height: 16px; color: var(--ui-dtl-faint); }
.ui-dtl__main { position: relative; min-width: 0; border-radius: 4px; outline: none; cursor: crosshair; touch-action: pan-y; }
.ui-dtl__main:focus-visible { outline: 2px solid var(--ui-dtl-focus); outline-offset: 2px; }
.ui-dtl__chart { position: relative; height: 156px; }
.ui-dtl__svg { position: absolute; inset: 0; overflow: visible; }
.ui-dtl__stop-add { stop-color: var(--ui-dtl-add-fill); }
.ui-dtl__stop-del { stop-color: var(--ui-dtl-del-fill); }
.ui-dtl__grid { stroke: var(--ui-dtl-line); stroke-width: 1; stroke-dasharray: 2 4; }
.ui-dtl__base { stroke: var(--ui-dtl-hair); stroke-width: 1; }
.ui-dtl__line { fill: none; stroke-width: 1.5; stroke-linecap: round; stroke-linejoin: round; }
.ui-dtl__line[data-kind="add"] { stroke: var(--ui-dtl-add); }
.ui-dtl__line[data-kind="del"] { stroke: var(--ui-dtl-del); }
.ui-dtl__line[data-kind="net"] { stroke: var(--ui-dtl-net); stroke-width: 1; stroke-dasharray: 3 3; }
.ui-dtl__now { stroke: var(--ui-dtl-hair); stroke-width: 1; stroke-dasharray: 2 3; }

/* Dots: where the lines end, or where the open edit sits */
.ui-dtl__dot { position: absolute; z-index: 1; width: 6px; height: 6px; margin: -3px 0 0 -3px; border-radius: 50%; box-shadow: 0 0 0 1.5px var(--ui-dtl-card); pointer-events: none; }
.ui-dtl__dot[data-kind="add"] { background: var(--ui-dtl-add); }
.ui-dtl__dot[data-kind="del"] { background: var(--ui-dtl-del); }
.ui-dtl__dot[data-kind="net"] { width: 5px; height: 5px; margin: -2.5px 0 0 -2.5px; background: var(--ui-dtl-net); }
.ui-dtl__dot[data-kind="wait"] { background: var(--ui-dtl-faint); }
/* The one motion that catches the eye: while the agent writes, the line ends breathe out a soft ring */
.ui-dtl__dot[data-glow]::after { content: ""; position: absolute; inset: -4px; border-radius: 50%; background: currentColor; opacity: 0; animation: ui-dtl-glow 1.6s ease-out infinite; }
.ui-dtl__dot[data-glow][data-kind="add"] { color: var(--ui-dtl-add); }
.ui-dtl__dot[data-glow][data-kind="del"] { color: var(--ui-dtl-del); }
.ui-dtl__dot[data-glow][data-kind="del"]::after { animation-delay: 0.4s; }
.ui-dtl__dot[data-glow][data-kind="wait"] { color: var(--ui-dtl-faint); }

/* Time under the chart */
.ui-dtl__axis { position: relative; height: 24px; }
.ui-dtl__axis > span { position: absolute; top: 6px; transform: translateX(-50%); font-size: 11px; line-height: 16px; color: var(--ui-dtl-faint); }
.ui-dtl__axis > span[data-edge="start"] { transform: none; }
.ui-dtl__axis > span[data-edge="end"] { transform: translateX(-100%); }

/* ----- Files: one row per file with its own diff bar ----- */
.ui-dtl__files { padding: 6px; }
.ui-dtl__files ul { position: relative; z-index: 0; display: grid; grid-auto-rows: var(--ui-dtl-row); min-height: calc(var(--ui-dtl-row) * var(--ui-dtl-rows)); list-style: none; }
/* More files than rows: the list scrolls inside a fixed height and fades at its edges */
.ui-dtl__scroll { position: relative; max-height: calc(var(--ui-dtl-row) * var(--ui-dtl-rows)); overflow: hidden auto; overscroll-behavior: contain; scrollbar-width: thin; border-radius: inherit; }
.ui-dtl__scroll[data-more] { -webkit-mask: linear-gradient(#000 calc(100% - 20px), transparent); mask: linear-gradient(#000 calc(100% - 20px), transparent); padding-bottom: 12px; max-height: calc(var(--ui-dtl-row) * var(--ui-dtl-rows) - 4px); }
.ui-dtl__scroll:focus-visible { outline: 2px solid var(--ui-dtl-focus); outline-offset: 2px; }
/* The file the agent is on now: a soft wash that glides from row to row */
.ui-dtl__current { position: absolute; top: 0; left: 0; right: 0; height: var(--ui-dtl-row); border-radius: var(--aui-radius, 10px); background: var(--ui-dtl-subtle); transition: transform 420ms var(--ui-dtl-ease); animation: ui-dtl-fade 300ms ease both; }
.ui-dtl__row { display: grid; grid-template-columns: 16px minmax(0, 0.9fr) minmax(0, 1fr) var(--ui-dtl-count, 72px); align-items: center; column-gap: 10px; padding: 0 10px; border-radius: var(--aui-radius, 10px); transition: opacity 200ms ease; }
/* A row arrives: it rises a few pixels out of a blur, and its bar grows out from the left */
.ui-dtl__row[data-in] { animation: ui-dtl-rise 520ms var(--ui-dtl-ease) both; }
.ui-dtl__files[data-hover] .ui-dtl__row[data-in]:not([data-on]) { opacity: 0.4; }
/* Two-tone glyphs by type, as in the App Shell: documents and code blue, images pink, sheets green, folders amber */
.ui-dtl__glyph { display: block; margin: 1px; color: var(--ui-dtl-blue); }
.ui-dtl__glyph[data-type="code"] { color: var(--ui-dtl-blue); }
.ui-dtl__glyph[data-type="image"] { color: var(--ui-dtl-pink); }
.ui-dtl__glyph[data-type="sheet"] { color: var(--ui-dtl-green); }
.ui-dtl__glyph[data-type="folder"] { color: var(--ui-dtl-amber); }
.ui-dtl__path { min-width: 0; overflow: hidden; font-size: 13px; line-height: 18px; white-space: nowrap; text-overflow: ellipsis; }
.ui-dtl__track { display: flex; align-items: center; height: 100%; min-width: 0; }
/* The bar: its length is the file's share of the busiest file, each edit one piece of it */
.ui-dtl__bar { display: flex; gap: 2px; height: 8px; min-width: 6px; transition: width 600ms var(--ui-dtl-ease); animation: ui-dtl-grow 700ms var(--ui-dtl-ease) both; transform-origin: left center; }
.ui-dtl__edit { display: flex; min-width: 3px; overflow: hidden; border-radius: 3px; transition: flex-grow 600ms var(--ui-dtl-ease), opacity 200ms ease; animation: ui-dtl-piece 600ms var(--ui-dtl-ease) both; }
.ui-dtl__piece { display: block; min-width: 1px; height: 100%; }
.ui-dtl__piece[data-kind="add"] { background: color-mix(in srgb, var(--ui-dtl-add) 75%, transparent); }
.ui-dtl__piece[data-kind="del"] { background: color-mix(in srgb, var(--ui-dtl-del) 75%, transparent); }
.ui-dtl__piece[data-kind="bin"] { flex: none; width: 6px; border-radius: 2px; background: var(--ui-dtl-faint); animation: ui-dtl-fade 400ms ease both; }
/* The open edit: its own piece stays bright, the rest of the bar steps back */
.ui-dtl__row[data-on] .ui-dtl__bar:has([data-on]) > :not([data-on]) { opacity: 0.3; }
.ui-dtl__count { display: flex; justify-content: flex-end; gap: 6px; font-size: 12.5px; line-height: 16px; font-weight: 600; white-space: nowrap; }
.ui-dtl__count [data-kind="add"] { color: var(--ui-dtl-add-ink); }
.ui-dtl__count [data-kind="del"] { color: var(--ui-dtl-del-ink); }
.ui-dtl__count [data-zero] { color: var(--ui-dtl-faint); }
.ui-dtl__brief { display: none; }
.ui-dtl__none { display: flex; align-items: center; height: var(--ui-dtl-row); padding: 0 10px; font-size: 12.5px; color: var(--ui-dtl-muted); }
.ui-dtl__bin { font-weight: 400; color: var(--ui-dtl-muted); }
/* Hovering a row pins its edits to the chart's baseline */
.ui-dtl__pin { position: absolute; bottom: -2.5px; width: 5px; height: 5px; margin-left: -2.5px; border-radius: 50%; box-shadow: 0 0 0 2px var(--ui-dtl-card); pointer-events: none; animation: ui-dtl-fade 200ms ease both; }
.ui-dtl__pin[data-kind="add"] { background: var(--ui-dtl-add); }
.ui-dtl__pin[data-kind="del"] { background: var(--ui-dtl-del); }
.ui-dtl__pin[data-kind="bin"] { background: var(--ui-dtl-faint); }

/* ----- Hover: a hairline guide through chart and files, and the edit as a popover ----- */
.ui-dtl__guide { position: absolute; top: 0; bottom: 24px; width: 0; margin-left: -0.5px; border-left: 1px solid var(--ui-dtl-hair); pointer-events: none; transition: left 90ms ease-out; }
.ui-dtl__tip { position: absolute; top: -10px; z-index: 3; width: ${TIP_W}px; max-width: calc(100cqw - 16px); padding: 10px 12px 12px; border-radius: var(--aui-radius-lg, 16px); background: var(--ui-dtl-pop); box-shadow: var(--ui-dtl-shadow-pop); pointer-events: none; opacity: 0; transform: scale(0.98); transform-origin: top center; transition: left 90ms ease-out, opacity 140ms ease, transform 180ms var(--ui-dtl-ease); }
.ui-dtl__tip[data-open] { opacity: 1; transform: none; }
.ui-dtl__tip-head { display: flex; align-items: baseline; gap: 8px; font-size: 12px; line-height: 18px; }
.ui-dtl__tip-path { flex: 1; min-width: 0; overflow: hidden; white-space: nowrap; text-overflow: ellipsis; font-weight: 500; }
.ui-dtl__tip-time { flex: none; color: var(--ui-dtl-muted); }
/* Two rows as in the chart's own colors: a short bar, the running total and what this edit added to it */
.ui-dtl__tip-rows { display: grid; gap: 4px; margin-top: 6px; padding-top: 6px; border-top: 1px solid var(--ui-dtl-line); }
.ui-dtl__tip-rows > div { display: grid; grid-template-columns: minmax(0, 1fr) auto; align-items: center; column-gap: 8px; padding-left: 9px; box-shadow: inset 2px 0 0 var(--ui-dtl-add); }
.ui-dtl__tip-rows > div[data-kind="del"] { box-shadow: inset 2px 0 0 var(--ui-dtl-del); }
.ui-dtl__tip-rows dt { font-size: 12px; line-height: 18px; color: var(--ui-dtl-muted); }
.ui-dtl__tip-rows dd { display: contents; }
.ui-dtl__tip-rows dd b { grid-row: 2; font-size: 13px; font-weight: 500; line-height: 18px; color: var(--ui-dtl-ink); }
.ui-dtl__tip-rows dd span { grid-column: 2; grid-row: 2; font-size: 12px; font-weight: 500; line-height: 18px; color: var(--ui-dtl-add-ink); }
.ui-dtl__tip-rows div[data-kind="del"] dd span { color: var(--ui-dtl-del-ink); }
.ui-dtl__tip-note { margin-top: 8px; font-size: 11.5px; line-height: 16px; color: var(--ui-dtl-muted); }
.ui-dtl__diff { display: grid; margin-top: 8px; overflow: hidden; border-radius: var(--aui-radius-sm, 7px); background: var(--ui-dtl-subtle); box-shadow: inset 0 0 0 1px var(--ui-dtl-line); font-family: var(--ui-dtl-mono); font-size: 10.5px; line-height: 18px; color: var(--ui-dtl-muted); }
.ui-dtl__diff code { display: block; overflow: hidden; padding: 0 8px 0 0; font: inherit; white-space: pre; text-overflow: ellipsis; }
.ui-dtl__diff code > span { display: inline-block; width: 18px; text-align: center; color: var(--ui-dtl-faint); }
.ui-dtl__diff code[data-kind="add"] { background: var(--ui-dtl-add-bg); color: var(--ui-dtl-ink); }
.ui-dtl__diff code[data-kind="add"] > span { color: var(--ui-dtl-add-ink); }
.ui-dtl__diff code[data-kind="del"] { background: var(--ui-dtl-del-bg); color: var(--ui-dtl-ink); }
.ui-dtl__diff code[data-kind="del"] > span { color: var(--ui-dtl-del-ink); }

/* ----- Foot: the legend, with the net as its number ----- */
/* On the tray, under the panels */
.ui-dtl__foot { display: flex; align-items: center; gap: 16px; padding: 10px 12px 7px; font-size: 12.5px; line-height: 16px; color: var(--ui-dtl-muted); }
.ui-dtl__key { display: inline-flex; align-items: center; gap: 6px; white-space: nowrap; }
.ui-dtl__key::before { content: ""; width: 12px; height: 2px; border-radius: 1px; background: var(--ui-dtl-add); }
.ui-dtl__key[data-kind="del"]::before { background: var(--ui-dtl-del); }
.ui-dtl__key[data-kind="net"]::before { height: 0; border-top: 1px dashed var(--ui-dtl-net); background: none; }
.ui-dtl__key b { font-weight: 600; color: var(--ui-dtl-ink); }

/* ----- Agent mark: its own 3×3 pattern in blue; a wave twinkles across it while it writes ----- */
.ui-dtl__mark { display: grid; flex: none; grid-template-columns: repeat(3, 3px); grid-auto-rows: 3px; gap: 1.5px; place-content: center; width: 16px; height: 16px; }
.ui-dtl__mark > i { border-radius: 0.75px; background: var(--ui-dtl-mark); opacity: 0; transition: opacity 240ms ease; }
.ui-dtl__mark > i[data-on] { opacity: 1; }
.ui-dtl__mark[data-busy] > i { animation: ui-dtl-pixel 1.2s ease-in-out infinite both; }
.ui-dtl__mark[data-busy] > i:not([data-on]) { opacity: 0.16; }

@keyframes ui-dtl-pixel { 0%, 100% { opacity: 1; } 50% { opacity: 0.2; } }
@keyframes ui-dtl-glow { 0% { opacity: 0.35; transform: scale(0.4); } 100% { opacity: 0; transform: scale(1.3); } }
@keyframes ui-dtl-rise { from { opacity: 0; transform: translateY(6px); filter: blur(3px); } }
@keyframes ui-dtl-grow { from { transform: scaleX(0); } }
@keyframes ui-dtl-piece { from { flex-grow: 0; opacity: 0; } }
@keyframes ui-dtl-fade { from { opacity: 0; } }

/* Narrow: the totals move under the name, the axis loses its lighter labels */
@container ui-dtl (max-width: 440px) {
  .ui-dtl__path .ui-dtl__dir { display: none; }
  .ui-dtl__row { grid-template-columns: 16px minmax(0, 1fr) minmax(0, 0.7fr) var(--ui-dtl-count-brief, 64px); }
  .ui-dtl__count .ui-dtl__full { display: none; }
  .ui-dtl__count .ui-dtl__brief { display: inline; }
  .ui-dtl__head { flex-wrap: wrap; }
  .ui-dtl__totals { order: 3; width: 100%; padding-left: 26px; }
  .ui-dtl__row { padding: 0 6px; column-gap: 8px; }
  .ui-dtl__across { display: none; }
  .ui-dtl { --ui-dtl-scale: 34px; }
  .ui-dtl__foot { gap: 12px; }
}

@media (prefers-reduced-motion: reduce) {
  .ui-dtl *, .ui-dtl *::before, .ui-dtl *::after { animation: none !important; transition: none !important; }
}
`;
