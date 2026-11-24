"use client";

/*
 * affectUI Pro – licensed under https://www.affectui.com/license, not under this project's open-source license. Don't copy it out of this project.
 */
import { useLayoutEffect, useRef, useState, type CSSProperties, type KeyboardEvent, type ReactNode } from "react";

/*
 * Judge Bracket – how an LLM judge picks the best of several attempts, as a tournament, in a single self-contained file.
 *   · every attempt – another model, prompt or temperature – starts on the left; the judge compares them two at a time
 *   · the one it prefers moves on to the next round, the other fades back but stays
 *   · when the final is decided, the winner's way through the bracket draws itself in blue and its slot in the final gets a cup
 *   · a click on a match shows both answers side by side with the judge's scores and why – and Use this for the winner
 * Wide containers lay it out as a bracket; narrow ones as a list per round. The styles are injected below.
 * Classic style: solid colors and 1px edges; the two answers below are white cards on a gray layer.
 */

export type Contender = {
  id: string;
  /** What makes this attempt different, in a few words – e.g. "Sonnet · short" */
  name: string;
  /** A small mark before the name – e.g. the model maker's logo */
  icon?: ReactNode;
  /** A quiet line about it, e.g. "118 words · 2.1s" */
  meta?: string;
  /** What it produced – shown when you open one of its matches */
  output?: string;
};

export type Verdict = {
  /** The id of the contender the judge prefers */
  winner: string;
  /** Why, in a sentence */
  reason?: string;
  /** The judge's scores for the upper and the lower contender of the match, e.g. [8.4, 7.1] */
  scores?: [number, number];
};

export type JudgeBracketProps = {
  /** Every attempt, in seed order – 2, 4, 8 or 16; neighbours meet in the first round */
  contenders: Contender[];
  /** What the judge decided, by match: "round:match" from 0, e.g. "0:2" for the third match of the first round */
  verdicts?: Record<string, Verdict>;
  /** The match the judge works on right now, same key */
  judging?: string;
  /** Who judges – e.g. "Claude Opus" */
  judge?: string;
  /** What the attempts are for – shown muted next to the title */
  task?: string;
  /** Use the winner. Without it, the winner has no button */
  onPick?: (winner: Contender) => void;
  title?: string;
  className?: string;
};

/* ---------- Geometry ---------- */

/** A contender's row, the room between the two of a match, between matches, and between rounds */
const SLOT = 40;
const PAIR = 4;
const MATCH_GAP = 16;
const COL_GAP = 28;
/** Below this width per round the bracket becomes a list */
const COL_MIN = 176;
const RADIUS = 6;

const roundName = (r: number, rounds: number) => (r === rounds - 1 ? "Final" : r === rounds - 2 ? "Semifinal" : r === rounds - 3 ? "Quarterfinal" : `Round ${r + 1}`);
const fmt = (n: number) => n.toFixed(1);

type Match = {
  key: string;
  round: number;
  index: number;
  a?: Contender;
  b?: Contender;
  verdict?: Verdict;
  winner?: Contender;
  /** Slot centers, in the bracket's own coordinates */
  ya: number;
  yb: number;
};

/** Every match of every round: who's in it so far, and where its two slots sit */
function build(contenders: Contender[], verdicts: Record<string, Verdict>) {
  const byId = new Map(contenders.map((c) => [c.id, c]));
  const rounds = Math.max(1, Math.round(Math.log2(Math.max(2, contenders.length))));
  const all: Match[][] = [];
  // First round: neighbours meet; a slot's center from its place in the column
  // Always a full first round – places nobody fills stay empty, so an odd field (or none yet) still makes a bracket
  const field: (Contender | undefined)[] = Array.from({ length: 2 ** rounds }, (_, i) => contenders[i]);
  let centers = field.map((_, s) => Math.floor(s / 2) * (2 * SLOT + PAIR + MATCH_GAP) + (s % 2) * (SLOT + PAIR) + SLOT / 2);
  let entrants = field;
  for (let r = 0; r < rounds; r++) {
    const row: Match[] = [];
    const next: (Contender | undefined)[] = [];
    const nextCenters: number[] = [];
    for (let m = 0; m < entrants.length / 2; m++) {
      const key = `${r}:${m}`;
      const a = entrants[2 * m];
      const b = entrants[2 * m + 1];
      const verdict = a && b ? verdicts[key] : undefined;
      // A verdict only counts for one of the two; with an odd field, whoever has no opponent in the first round moves on
      const bye = r === 0 && !a !== !b;
      const winner = bye ? (a ?? b) : verdict && (verdict.winner === a?.id || verdict.winner === b?.id) ? byId.get(verdict.winner) : undefined;
      const ya = centers[2 * m];
      const yb = centers[2 * m + 1];
      row.push({ key, round: r, index: m, a, b, verdict, winner, ya, yb });
      next.push(winner);
      nextCenters.push((ya + yb) / 2);
    }
    all.push(row);
    entrants = next;
    centers = nextCenters;
  }
  const final = all[rounds - 1][0];
  const height = 2 ** (rounds - 1) * (2 * SLOT + PAIR) + (2 ** (rounds - 1) - 1) * MATCH_GAP;
  return { rounds: all, champion: final.winner, height };
}

/** From a slot's right edge over to the next round: across, down or up to the middle of the match, across again – rounded */
const link = (x1: number, y1: number, x2: number, y2: number) => {
  const mx = (x1 + x2) / 2;
  if (Math.abs(y1 - y2) < 1) return `M${x1} ${y1}H${x2}`;
  const s = Math.sign(y2 - y1);
  const r = Math.min(RADIUS, Math.abs(y2 - y1) / 2, (x2 - x1) / 2);
  return `M${x1} ${y1}H${mx - r}Q${mx} ${y1} ${mx} ${y1 + s * r}V${y2 - s * r}Q${mx} ${y2} ${mx + r} ${y2}H${x2}`;
};

/* ---------- Icons ---------- */

/* The mark and the check: drawn for affectUI after Hugeicons Free (MIT, © Hugeicons, hugeicons.com) */
const BracketMark = () => (
  <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">
    <path d="M2 3.5h3.5v9H2M5.5 8h3.5" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" opacity="0.45" />
    <rect x="9.5" y="5.6" width="5" height="4.8" rx="1.4" fill="currentColor" />
  </svg>
);
const Check = () => (
  <svg width="10" height="10" viewBox="0 0 24 24" fill="none" aria-hidden="true">
    <path d="M5 14.5C5 14.5 6.5 14.5 8.5 18C8.5 18 14.06 8.83 19 7" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" strokeWidth="3" />
  </svg>
);
const Spinner = () => (
  <svg className="ui-jb__spin" width="10" height="10" viewBox="0 0 24 24" fill="none" aria-hidden="true">
    <circle cx="12" cy="12" r="8.5" stroke="currentColor" strokeOpacity="0.25" strokeWidth="3" />
    <path d="M12 3.5A8.5 8.5 0 0 1 20.5 12" stroke="currentColor" strokeLinecap="round" strokeWidth="3" />
  </svg>
);
/* The winner's cup – drawn for affectUI */
const Cup = () => (
  <svg width="12" height="12" viewBox="0 0 24 24" fill="none" aria-hidden="true">
    <path d="M7 4h10v5a5 5 0 0 1-10 0V4Z" fill="currentColor" />
    <path d="M7 6H4.5v1.5A3.5 3.5 0 0 0 8 11M17 6h2.5v1.5A3.5 3.5 0 0 1 16 11M12 14v4M8.5 20h7" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
  </svg>
);

/* ---------- Component ---------- */

export function JudgeBracket({ contenders, verdicts = {}, judging, judge, task, onPick, title = "Judge", className }: JudgeBracketProps) {
  const boxRef = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(0);
  useLayoutEffect(() => {
    const el = boxRef.current;
    if (!el) return;
    setWidth(el.clientWidth);
    const ro = new ResizeObserver(() => setWidth(el.clientWidth));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const { rounds, champion, height } = build(contenders, verdicts);
  const R = rounds.length;
  const cols = R;
  const colW = width ? Math.floor((width - (cols - 1) * COL_GAP) / cols) : 0;
  const narrow = width > 0 && colW < COL_MIN;
  const colX = (r: number) => r * (colW + COL_GAP);
  const matches = rounds.flat();
  const done = matches.filter((m) => m.winner).length;
  const live = matches.find((m) => m.key === judging && m.a && m.b && !m.winner);
  // The round the judge is in: the first with an open match
  const current = rounds.findIndex((row) => row.some((m) => !m.winner));

  // What the panel shows: the match you picked – else the one being judged, the final, or the first
  const [picked, setPicked] = useState<string | null>(null);
  const shown = matches.find((m) => m.key === picked) ?? live ?? (champion ? rounds[R - 1][0] : (matches.filter((m) => m.winner).pop() ?? matches[0]));

  // Every match is a stop on the way: arrows move through the bracket, Enter opens one
  const focusMatch = (key: string) => boxRef.current?.querySelector<HTMLElement>(`[data-key="${key}"]`)?.focus();
  const onKey = (e: KeyboardEvent<HTMLElement>, m: Match) => {
    let to: string | undefined;
    if (e.key === "ArrowDown") to = rounds[m.round][m.index + 1]?.key;
    else if (e.key === "ArrowUp") to = rounds[m.round][m.index - 1]?.key;
    else if (e.key === "ArrowRight") to = rounds[m.round + 1]?.[Math.floor(m.index / 2)]?.key;
    else if (e.key === "ArrowLeft") to = rounds[m.round - 1]?.[m.index * 2]?.key;
    else if (e.key === "Escape" && picked) {
      e.preventDefault();
      setPicked(null);
      return;
    }
    if (!to) return;
    e.preventDefault();
    focusMatch(to);
  };
  const toggle = (m: Match) => setPicked(picked === m.key ? null : m.key);

  // The panel's height follows its content, so it eases between matches
  const panelRef = useRef<HTMLDivElement>(null);
  const [panelH, setPanelH] = useState<number | undefined>(undefined);
  useLayoutEffect(() => {
    const el = panelRef.current;
    if (!el) return;
    setPanelH(el.offsetHeight);
    const ro = new ResizeObserver(() => setPanelH(el.offsetHeight));
    ro.observe(el);
    return () => ro.disconnect();
  }, [shown?.key]);

  const label = (m: Match) => {
    const name = `${roundName(m.round, R)}${rounds[m.round].length > 1 ? ` ${m.index + 1}` : ""}`;
    if (m.round === 0 && !m.a !== !m.b) return `${name}: ${(m.a ?? m.b)!.name} moves on without an opponent`;
    return `${name}: ${m.a?.name ?? "to be decided"} against ${m.b?.name ?? "to be decided"}${m.winner ? `, ${m.winner.name} won` : m === live ? ", being judged" : ""}`;
  };

  const slot = (m: Match, side: "a" | "b") => {
    const c = m[side];
    const won = !!c && m.winner?.id === c.id;
    const lost = !!c && !!m.winner && !won;
    const score = m.verdict?.scores?.[side === "a" ? 0 : 1];
    const champ = won && m.round === R - 1;
    return (
      <span
        className="ui-jb__slot"
        data-side={side}
        data-won={won ? "" : undefined}
        data-lost={lost ? "" : undefined}
        data-champ={champ ? "" : undefined}
        data-empty={c ? undefined : ""}
        style={champ ? ({ "--ui-jb-rounds": R } as CSSProperties) : undefined}
      >
        {c ? (
          // Keyed by who's in it, so a contender moving up slides in
          <span className="ui-jb__slot-in" key={c.id} data-arrive={m.round > 0 ? "" : undefined}>
            {c.icon && <span className="ui-jb__tile">{c.icon}</span>}
            <span className="ui-jb__name" dir="auto" title={c.name}>
              {c.name}
            </span>
            {champ && (
              <span className="ui-jb__cup" aria-label="Winner">
                <Cup />
              </span>
            )}
            {/* Narrow there's only room for the name – the winner keeps its color, the scores are in the match below */}
            {score !== undefined && !narrow ? (
              <span className="ui-jb__score">{fmt(score)}</span>
            ) : won && !champ && !narrow ? (
              <span className="ui-jb__won">
                <Check />
              </span>
            ) : null}
          </span>
        ) : m.round === 0 && m.winner ? (
          <span className="ui-jb__bye">No opponent</span>
        ) : null}
      </span>
    );
  };

  return (
    <div className={["ui-jb", className].filter(Boolean).join(" ")} data-narrow={narrow ? "" : undefined} data-picking={picked ? "" : undefined}>
      <style href="ui-judge-bracket" precedence="default">
        {css}
      </style>

      <header className="ui-jb__head">
        <span className="ui-jb__mark">
          <BracketMark />
        </span>
        <span className="ui-jb__title">{title}</span>
        {task && (
          <span className="ui-jb__task" dir="auto" title={task}>
            {task}
          </span>
        )}
        <span className="ui-jb__live" data-on={live ? "" : undefined} aria-hidden={live ? undefined : true}>
          <Spinner />
          Judging
        </span>
        <span className="ui-jb__sum" aria-live="polite">
          {champion ? `${champion.name} wins` : current >= 0 ? `${roundName(current, R)} · ${done}/${matches.length}` : `${done}/${matches.length}`}
        </span>
      </header>

      <div
        ref={boxRef}
        className="ui-jb__bracket"
        role="group"
        aria-label={`${contenders.length} attempts${judge ? `, judged by ${judge}` : ""}`}
        style={narrow ? undefined : { height }}
      >
        {!narrow && width > 0 && (
          <>
            {/* The rounds' names over their columns */}
            <div className="ui-jb__rounds" aria-hidden="true">
              {rounds
                .map((_, r) => roundName(r, R))
                .map((n, i) => (
                  <span key={n + i} style={{ left: colX(i), width: colW }} data-on={i === current ? "" : undefined}>
                    {n}
                  </span>
                ))}
            </div>

            <svg className="ui-jb__lines" width={width} height={height} aria-hidden="true">
              {/* From every match into the next round – the final has nowhere further to go */}
              {matches
                .filter((m) => m.round < R - 1)
                .map((m) => {
                  const x1 = colX(m.round) + colW;
                  const x2 = colX(m.round + 1);
                  const y2 = (m.ya + m.yb) / 2;
                  return (["a", "b"] as const).map((side) => {
                    const c = m[side];
                    const st = !m.winner ? "open" : m.winner.id === c?.id ? "won" : "lost";
                    return <path key={`${m.key}${side}`} className="ui-jb__line" data-state={st} d={link(x1, side === "a" ? m.ya : m.yb, x2, y2)} />;
                  });
                })}
              {/* The winner's way through the bracket – it draws itself once the final is decided, round after round */}
              {champion &&
                matches
                  .filter((m) => m.winner?.id === champion.id && m.round < R - 1)
                  .map((m) => {
                    const side = m.a?.id === champion.id ? "a" : "b";
                    return (
                      <path
                        key={`${m.key}:path`}
                        className="ui-jb__line ui-jb__line--path"
                        d={link(colX(m.round) + colW, side === "a" ? m.ya : m.yb, colX(m.round + 1), (m.ya + m.yb) / 2)}
                        pathLength={1}
                        style={{ "--ui-jb-step": m.round } as CSSProperties}
                      />
                    );
                  })}
            </svg>

            {matches.map((m) => (
              <button
                key={m.key}
                type="button"
                className="ui-jb__match"
                data-key={m.key}
                data-live={m === live ? "" : undefined}
                data-dim={picked && picked !== m.key ? "" : undefined}
                aria-pressed={shown === m}
                aria-label={label(m)}
                disabled={!m.a && !m.b}
                style={{ left: colX(m.round), top: m.ya - SLOT / 2, width: colW, height: m.yb - m.ya + SLOT, "--ui-jb-gap": `${m.yb - m.ya - SLOT}px` } as CSSProperties}
                onClick={() => toggle(m)}
                onKeyDown={(e) => onKey(e, m)}
              >
                {slot(m, "a")}
                {slot(m, "b")}
              </button>
            ))}
          </>
        )}

        {/* Narrow: a list per round, a row per match */}
        {narrow &&
          rounds.map((row, r) => (
            <div key={r} className="ui-jb__list" data-on={r === current ? "" : undefined}>
              <span className="ui-jb__list-name">{roundName(r, R)}</span>
              {row.map((m) => (
                <button
                  key={m.key}
                  type="button"
                  className="ui-jb__match ui-jb__match--row"
                  data-key={m.key}
                  data-live={m === live ? "" : undefined}
                  data-dim={picked && picked !== m.key ? "" : undefined}
                  aria-pressed={shown === m}
                  aria-label={label(m)}
                  disabled={!m.a && !m.b}
                  onClick={() => toggle(m)}
                  onKeyDown={(e) => {
                    const flat = matches.indexOf(m);
                    const to = e.key === "ArrowDown" ? matches[flat + 1] : e.key === "ArrowUp" ? matches[flat - 1] : undefined;
                    if (e.key === "Escape" && picked) {
                      e.preventDefault();
                      setPicked(null);
                    } else if (to) {
                      e.preventDefault();
                      focusMatch(to.key);
                    }
                  }}
                >
                  {slot(m, "a")}
                  {slot(m, "b")}
                </button>
              ))}
            </div>
          ))}
      </div>

      {/* The match you picked – or the one being judged, or the final – with both answers side by side */}
      {shown && (
        <section className="ui-jb__panel" aria-label="Match" aria-live="polite" style={{ height: panelH }}>
          <div className="ui-jb__panel-in" ref={panelRef} key={shown.key}>
            <div className="ui-jb__panel-head">
              <span className="ui-jb__panel-name">
                {roundName(shown.round, R)}
                {rounds[shown.round].length > 1 ? ` ${shown.index + 1}` : ""}
              </span>
              <span className="ui-jb__panel-meta">
                {shown === live ? `${judge ?? "The judge"} is comparing…` : shown.winner ? (judge ? `Judged by ${judge}` : "Judged") : "Not judged yet"}
              </span>
            </div>
            <div className="ui-jb__versus">
              {(["a", "b"] as const).map((side) => {
                const c = shown[side];
                const won = !!c && shown.winner?.id === c.id;
                const score = shown.verdict?.scores?.[side === "a" ? 0 : 1];
                return (
                  <div key={side} className="ui-jb__answer" data-won={won ? "" : undefined} data-lost={c && shown.winner && !won ? "" : undefined}>
                    <div className="ui-jb__answer-head">
                      {c?.icon && <span className="ui-jb__tile">{c.icon}</span>}
                      <span className="ui-jb__answer-name" dir="auto">
                        {c?.name ?? "To be decided"}
                      </span>
                      {won && <span className="ui-jb__badge">Winner</span>}
                      {score !== undefined && <span className="ui-jb__score">{fmt(score)}</span>}
                    </div>
                    {c?.meta && <span className="ui-jb__answer-meta">{c.meta}</span>}
                    {/* Long answers scroll in their box – so it takes focus, to scroll it with the keys */}
                    <p className="ui-jb__output" dir="auto" tabIndex={c?.output ? 0 : undefined} aria-label={c?.output ? `Answer of ${c.name}` : undefined}>
                      {c?.output ?? (c ? "No output given." : contenders.length ? "Waits for the round before." : "No attempts yet.")}
                    </p>
                  </div>
                );
              })}
            </div>
            {shown.verdict?.reason && (
              <p className="ui-jb__reason" dir="auto">
                {shown.verdict.reason}
              </p>
            )}
            {onPick && champion && shown === rounds[R - 1][0] && (
              <div className="ui-jb__actions">
                <button type="button" className="ui-jb__btn" onClick={() => onPick(champion)}>
                  Use {champion.name}
                </button>
              </div>
            )}
          </div>
        </section>
      )}
    </div>
  );
}

const css = /* css */ `
/* Colors, sizes and motion as variables – override them on .ui-jb */
.ui-jb {
  --ui-jb-tray: var(--aui-subtle, #f0f0f0);
  --ui-jb-card: #ffffff;
  --ui-jb-strong: var(--aui-ink, #171717);
  --ui-jb-ink: var(--aui-ink, #171717);
  --ui-jb-text: var(--aui-muted, #6b6b6b);
  --ui-jb-muted: var(--aui-muted, #8a8a8a);
  --ui-jb-faint: var(--aui-placeholder, #b8b8b8);
  --ui-jb-line: var(--aui-border, #ececec);
  --ui-jb-fill: var(--aui-subtle, #f2f2f2);
  --ui-jb-well: #f7f7f7;
  /* A slot nobody has reached yet */
  --ui-jb-hint: #fcfcfc;
  --ui-jb-dash: #dcdcdf;
  /* The lines are solid colors, never see-through, so lines that meet keep their color */
  --ui-jb-rail: #e2e2e5;
  --ui-jb-won: #b4b4ba;
  --ui-jb-path: #83c7fe;
  --ui-jb-brand-bg: #eaf1ff;
  --ui-jb-brand-fg: #2f6bff;
  --ui-jb-ok-bg: #e8f6ee;
  --ui-jb-ok-fg: var(--aui-success, #1e8a4f);
  --ui-jb-focus: var(--aui-focus, rgba(0, 96, 226, 0.7));
  --ui-jb-solid: var(--aui-primary, #171717);
  --ui-jb-on-solid: var(--aui-on-primary, #ffffff);
  --ui-jb-shine: rgba(0, 0, 0, 0.22);
  /* A 1px edge and a soft lift */
  --ui-jb-shadow: 0 0 0 1px var(--ui-jb-line), 0 1px 2px rgba(0, 0, 0, 0.04);
  --ui-jb-shadow-hover: 0 0 0 1px var(--aui-border-strong, #e2e2e2), 0 2px 6px -2px rgba(0, 0, 0, 0.12);
  /* The one that lost: flat, the hairline only – same shape as the shadow, so it fades between them */
  --ui-jb-shadow-off: 0 0 0 1px var(--ui-jb-line), 0 1px 2px rgba(0, 0, 0, 0);
  /* How far what you didn't pick fades */
  --ui-jb-dim: 0.45;
  --ui-jb-ease: cubic-bezier(0.32, 0.72, 0.24, 1);
  position: relative;
  box-sizing: border-box;
  width: 100%;
  font-family: var(--aui-font, "Inter", "InterVariable", ui-sans-serif, system-ui, -apple-system, "Segoe UI", Roboto, sans-serif);
  font-size: 13px;
  font-weight: 400;
  line-height: 20px;
  color: var(--ui-jb-text);
  text-align: left;
  -webkit-font-smoothing: antialiased;
}
.ui-jb *, .ui-jb *::before, .ui-jb *::after { box-sizing: border-box; }
:where(.ui-jb) button { margin: 0; padding: 0; border: 0; background: none; font: inherit; color: inherit; text-align: inherit; cursor: pointer; -webkit-tap-highlight-color: transparent; }
.ui-jb button:focus-visible { outline: 2px solid var(--ui-jb-focus); outline-offset: 2px; }
.ui-jb p { margin: 0; }
.ui-jb svg { display: block; flex: none; }

/* ----- The bar on top ----- */
.ui-jb__head { display: flex; align-items: center; gap: 8px; min-width: 0; padding: 0 2px 12px; }
.ui-jb__mark { display: grid; flex: none; place-items: center; width: 16px; color: var(--ui-jb-muted); }
.ui-jb__title { flex: none; font-weight: 500; color: var(--ui-jb-strong); white-space: nowrap; }
.ui-jb__task { flex: 0 1 auto; min-width: 0; overflow: hidden; color: var(--ui-jb-muted); white-space: nowrap; text-overflow: ellipsis; }
.ui-jb__live { display: inline-flex; flex: none; align-items: center; gap: 4px; height: 18px; margin-left: auto; padding: 0 6px 0 4px; border-radius: calc(var(--aui-radius-sm, 7px) - 3px); background: var(--ui-jb-brand-bg); font-size: 11px; font-weight: 500; line-height: 16px; color: var(--ui-jb-brand-fg); white-space: nowrap; opacity: 0; transition: opacity 200ms ease; }
.ui-jb__live[data-on] { opacity: 1; }
.ui-jb__sum { flex: none; min-width: 120px; font-size: 12px; line-height: 16px; color: var(--ui-jb-muted); text-align: right; font-variant-numeric: tabular-nums; white-space: nowrap; }

/* ----- The bracket ----- */
.ui-jb__bracket { position: relative; margin-top: 22px; }
.ui-jb__rounds > span { position: absolute; top: -22px; overflow: hidden; font-size: 10px; font-weight: 500; line-height: 14px; letter-spacing: 0.5px; text-transform: uppercase; color: var(--ui-jb-faint); white-space: nowrap; text-overflow: ellipsis; transition: color 300ms ease; }
.ui-jb__rounds > span[data-on] { color: var(--ui-jb-muted); }
.ui-jb__lines { position: absolute; top: 0; left: 0; overflow: visible; pointer-events: none; }
.ui-jb__line { fill: none; stroke: var(--ui-jb-rail); stroke-width: 1.5; stroke-linecap: round; stroke-linejoin: round; transition: stroke 300ms ease; }
.ui-jb__line[data-state="won"] { stroke: var(--ui-jb-won); }
.ui-jb__line[data-state="lost"] { stroke-dasharray: 2 4; }
/* The winner's way: blue, drawing itself round after round */
.ui-jb__line--path { stroke: var(--ui-jb-path); stroke-dasharray: 1; stroke-dashoffset: 0; animation: ui-jb-draw 420ms calc(var(--ui-jb-step) * 320ms) var(--ui-jb-ease) both; }

/* A match: two slots, joined by the bracket – the whole of it is one button */
.ui-jb__match { position: absolute; z-index: 1; display: flex; flex-direction: column; justify-content: space-between; border-radius: calc(var(--aui-radius-lg, 16px) - 5px); transition: opacity 200ms ease; }
.ui-jb__match:disabled { cursor: default; }
.ui-jb__match[data-dim] { opacity: var(--ui-jb-dim); }
.ui-jb__match:focus-visible { opacity: 1; }
.ui-jb__slot { position: relative; display: flex; align-items: center; height: ${SLOT}px; border-radius: calc(var(--aui-radius-lg, 16px) - 6px); background: var(--aui-surface, var(--ui-jb-card)); box-shadow: var(--aui-shadow-card, var(--ui-jb-shadow)); transition: box-shadow 300ms ease, background-color 300ms ease; }
@media (hover: hover) {
  .ui-jb__match:not(:disabled):hover .ui-jb__slot:not([data-empty]) { box-shadow: var(--ui-jb-shadow-hover); }
}
.ui-jb__match[aria-pressed="true"] .ui-jb__slot:not([data-empty]) { box-shadow: var(--ui-jb-shadow-hover); }
/* Not decided yet: an empty, very light slot with a thin dashed edge */
.ui-jb__bye { padding: 0 10px; font-size: 11.5px; line-height: 16px; color: var(--ui-jb-faint); }
.ui-jb__slot[data-empty] { border: 1px dashed var(--ui-jb-dash); background: var(--ui-jb-hint); box-shadow: none; }
/* Lost: it fades back flat, but stays where it was */
.ui-jb__slot[data-lost] { background: var(--ui-jb-tray); box-shadow: none; }
.ui-jb__slot[data-lost] .ui-jb__name { color: var(--ui-jb-muted); }
.ui-jb__slot[data-lost] .ui-jb__tile { filter: grayscale(1); opacity: 0.6; }
.ui-jb__slot-in { display: flex; align-items: center; gap: 7px; width: 100%; min-width: 0; padding: 0 9px 0 10px; }
.ui-jb__slot-in[data-arrive] { animation: ui-jb-arrive 420ms var(--ui-jb-ease) both; }
.ui-jb__tile { display: grid; flex: none; place-items: center; width: 18px; height: 18px; border-radius: 5px; background: var(--ui-jb-card); box-shadow: var(--ui-jb-shadow); transition: filter 300ms ease, opacity 300ms ease; }
.ui-jb__tile > svg { width: 11px; height: 11px; }
.ui-jb__name { flex: 1; min-width: 0; overflow: hidden; font-size: 12.5px; font-weight: 500; line-height: 18px; color: var(--ui-jb-ink); white-space: nowrap; text-overflow: ellipsis; transition: color 300ms ease; }
.ui-jb__score { flex: none; font-size: 11.5px; line-height: 16px; color: var(--ui-jb-muted); font-variant-numeric: tabular-nums; }
.ui-jb__slot[data-won] .ui-jb__score { font-weight: 500; color: var(--ui-jb-ink); }
.ui-jb__won { display: grid; flex: none; place-items: center; width: 14px; height: 14px; border-radius: 50%; background: var(--ui-jb-fill); color: var(--ui-jb-text); }
/* Being judged: a light shimmer runs over both names */
.ui-jb__match[data-live] .ui-jb__name {
  background: linear-gradient(90deg, var(--ui-jb-ink) 0 40%, var(--ui-jb-shine) 50%, var(--ui-jb-ink) 60% 100%) 0 0 / 250% 100%;
  -webkit-background-clip: text;
  background-clip: text;
  color: transparent;
  animation: ui-jb-shine 900ms linear infinite;
}

/* The winner, in the final: a soft blue edge and a cup – they come once the blue way has reached it */
.ui-jb__slot[data-champ] { box-shadow: 0 0 0 1px color-mix(in srgb, var(--aui-blue, #0190fe) 30%, transparent), 0 2px 8px -3px color-mix(in srgb, var(--aui-blue, #0190fe) 25%, transparent); transition-delay: calc(var(--ui-jb-rounds, 3) * 320ms - 320ms); }
.ui-jb__cup { display: grid; flex: none; place-items: center; width: 18px; height: 18px; border-radius: 5px; background: var(--ui-jb-brand-bg); color: var(--ui-jb-brand-fg); animation: ui-jb-pop 300ms calc(var(--ui-jb-rounds, 3) * 320ms - 200ms) var(--ui-jb-ease) both; }

/* Narrow: a list per round */
.ui-jb[data-narrow] .ui-jb__bracket { display: grid; gap: 14px; margin-top: 0; }
.ui-jb__list { display: grid; gap: 6px; }
.ui-jb__list-name { font-size: 10px; font-weight: 500; line-height: 14px; letter-spacing: 0.5px; text-transform: uppercase; color: var(--ui-jb-faint); }
.ui-jb__list[data-on] .ui-jb__list-name { color: var(--ui-jb-muted); }
.ui-jb__match--row { position: relative; display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 1fr); gap: 6px; }
.ui-jb__match--row .ui-jb__slot { height: 36px; }
.ui-jb[data-narrow] .ui-jb__versus { grid-template-columns: minmax(0, 1fr); }
.ui-jb__match--row .ui-jb__slot-in { gap: 6px; padding: 0 8px; }
.ui-jb__match--row .ui-jb__name { font-size: 12px; }
/* In the list the names need the room: the winner keeps its full color while the other fades, the cup takes the logo's place */
.ui-jb[data-narrow] .ui-jb__slot[data-champ] .ui-jb__tile { display: none; }
/* In the list nothing slides in from the side – a new name fades in where it is */
.ui-jb[data-narrow] .ui-jb__slot-in[data-arrive] { animation-name: ui-jb-fade; }

/* ----- Both answers, side by side ----- */
.ui-jb__panel { margin-top: 18px; overflow: hidden; border-radius: var(--aui-radius-lg, 16px); background: var(--ui-jb-tray); transition: height 280ms var(--ui-jb-ease); }
.ui-jb__panel-in { display: grid; gap: 8px; padding: 10px 4px 4px; animation: ui-jb-fade 220ms ease both; }
.ui-jb__panel-head { display: flex; align-items: center; gap: 8px; min-width: 0; padding: 0 8px; }
.ui-jb__panel-name { flex: none; font-weight: 500; color: var(--ui-jb-strong); }
.ui-jb__panel-meta { min-width: 0; margin-left: auto; overflow: hidden; font-size: 12px; line-height: 16px; color: var(--ui-jb-muted); white-space: nowrap; text-overflow: ellipsis; }
.ui-jb__versus { display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 1fr); gap: 4px; }
.ui-jb__answer { display: grid; align-content: start; gap: 4px; min-width: 0; padding: 10px 12px 12px; border-radius: calc(var(--aui-radius-lg, 16px) - 4px); background: var(--aui-surface, var(--ui-jb-card)); box-shadow: var(--aui-shadow-card, var(--ui-jb-shadow)); transition: opacity 300ms ease; }
.ui-jb__answer[data-lost] { opacity: 0.6; }
.ui-jb__answer-head { display: flex; align-items: center; gap: 7px; min-width: 0; }
.ui-jb__answer-name { flex: 1; min-width: 0; overflow: hidden; font-size: 12.5px; font-weight: 500; line-height: 18px; color: var(--ui-jb-ink); white-space: nowrap; text-overflow: ellipsis; }
.ui-jb__answer[data-won] .ui-jb__score { font-weight: 500; color: var(--ui-jb-ink); }
.ui-jb__badge { display: inline-flex; flex: none; align-items: center; height: 16px; padding: 0 5px; border-radius: calc(var(--aui-radius-sm, 7px) - 3px); background: var(--ui-jb-brand-bg); font-size: 10.5px; font-weight: 500; line-height: 16px; color: var(--ui-jb-brand-fg); white-space: nowrap; animation: ui-jb-pop 260ms var(--ui-jb-ease) both; }
.ui-jb__answer-meta { font-size: 11px; line-height: 16px; color: var(--ui-jb-faint); font-variant-numeric: tabular-nums; }
.ui-jb__output { max-height: 72px; overflow: auto; overscroll-behavior: contain; border-radius: 4px; font-size: 12px; line-height: 18px; color: var(--ui-jb-text); white-space: pre-line; overflow-wrap: anywhere; scrollbar-width: thin; outline: none; }
.ui-jb__output:focus-visible { outline: 2px solid var(--ui-jb-focus); outline-offset: 2px; }
.ui-jb__reason { padding: 2px 8px; font-size: 12.5px; line-height: 18px; color: var(--ui-jb-text); overflow-wrap: anywhere; }
.ui-jb__actions { display: flex; justify-content: flex-end; padding: 0 2px 2px; }
.ui-jb__btn { display: inline-flex; align-items: center; height: 24px; padding: 0 9px; border-radius: calc(var(--aui-radius-sm, 7px) - 1px); background: var(--ui-jb-solid); font-size: 12px; font-weight: 500; color: var(--ui-jb-on-solid); white-space: nowrap; transition: opacity 160ms ease; }
.ui-jb__btn:hover { opacity: 0.88; }
.ui-jb__btn:active { transform: scale(0.97); }

.ui-jb__spin { animation: ui-jb-spin 900ms linear infinite; }

@media (pointer: coarse) {
  .ui-jb__btn { height: 32px; padding: 0 12px; }
}

@keyframes ui-jb-draw { from { stroke-dashoffset: 1; } to { stroke-dashoffset: 0; } }
@keyframes ui-jb-arrive { from { opacity: 0; transform: translateX(-${COL_GAP}px); } }
@keyframes ui-jb-pop { from { opacity: 0; scale: 0.9; } }
@keyframes ui-jb-fade { from { opacity: 0; } }
@keyframes ui-jb-spin { to { transform: rotate(360deg); } }
@keyframes ui-jb-shine { from { background-position: 100% 0; } to { background-position: 0 0; } }

@media (prefers-reduced-motion: reduce) {
  .ui-jb *, .ui-jb *::before, .ui-jb *::after { animation: none !important; transition: none !important; }
  .ui-jb__match[data-live] .ui-jb__name { background: none; color: var(--ui-jb-ink); }
}

/* Dark mode: follows a .dark class or data-theme="dark" on any ancestor, e.g. <html> */
:where(.dark, [data-theme="dark"]) .ui-jb {
  --ui-jb-tray: var(--aui-subtle, #19191c);
  --ui-jb-card: #232326;
  --ui-jb-strong: var(--aui-ink, #ededed);
  --ui-jb-ink: var(--aui-ink, #ededed);
  --ui-jb-text: var(--aui-muted, #a1a1a6);
  --ui-jb-muted: var(--aui-muted, #7c7c82);
  --ui-jb-faint: var(--aui-placeholder, #4a4a50);
  --ui-jb-line: var(--aui-border, #2f2f34);
  --ui-jb-fill: var(--aui-subtle, #2c2c30);
  --ui-jb-well: #28282b;
  --ui-jb-hint: rgba(255, 255, 255, 0.02);
  --ui-jb-dash: #34343a;
  --ui-jb-rail: #333338;
  --ui-jb-won: #5a5a61;
  --ui-jb-path: var(--aui-blue, #0190fe);
  --ui-jb-brand-bg: #1b2b4a;
  --ui-jb-brand-fg: #8ab4ff;
  --ui-jb-ok-bg: #163022;
  --ui-jb-ok-fg: var(--aui-green, #5fc88a);
  --ui-jb-focus: var(--aui-focus, rgba(77, 141, 255, 0.8));
  --ui-jb-solid: var(--aui-primary, #ededed);
  --ui-jb-on-solid: var(--aui-on-primary, #141416);
  --ui-jb-shine: rgba(255, 255, 255, 0.35);
  --ui-jb-shadow: 0 0 0 1px var(--ui-jb-line), 0 1px 2px rgba(0, 0, 0, 0.3);
  --ui-jb-shadow-hover: 0 0 0 1px var(--aui-border-strong, #3a3a40), 0 2px 6px -2px rgba(0, 0, 0, 0.5);
  --ui-jb-shadow-off: 0 0 0 1px var(--ui-jb-line), 0 1px 2px rgba(0, 0, 0, 0);
}
:where(.dark, [data-theme="dark"]) .ui-jb__slot[data-champ] { box-shadow: 0 0 0 1px color-mix(in srgb, var(--aui-blue, #4fb0fe) 40%, transparent), 0 2px 8px -3px rgba(0, 0, 0, 0.5); }
`;
