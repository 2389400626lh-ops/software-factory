"use client";

/*
 * affectUI Pro – licensed under https://www.affectui.com/license, not under this project's open-source license. Don't copy it out of this project.
 */
import { useEffect, useId, useLayoutEffect, useRef, useState, type CSSProperties, type KeyboardEvent, type ReactNode } from "react";

/*
 * Guardrail Funnel – the deterministic guardrails an agent's traffic passes through, in a single self-contained file.
 *   · every stage a fixed row: its icon and name, how many it stopped or changed, how many got through and the share still in
 *   · in the middle a funnel of soft bands, each as wide as what reached its stage – the part it stopped at its ends
 *     in the stage's color, what it changed as a band in the middle – joined to the next by a faint taper
 *   · a slow sheen runs down the bands, one after another
 *   · click or focus a stage and cards below show what it caught – the masked snippet, the rule that fired, and
 *     Allow or Override where a person can step in; for the first and last stage what they are made of instead –
 *     where requests came from, how answers got through – each with a thin bar of its share
 * The styles are injected below, so no extra files are needed.
 */

export type GuardrailTone = "gray" | "blue" | "pink" | "red" | "purple" | "orange" | "amber" | "green" | "teal";
export type GuardrailIcon = "requests" | "input" | "pii" | "tool" | "output" | "delivered";

export type GuardrailExample = {
  id: string;
  /** What was caught – the prompt, the tool call, the answer */
  text: string;
  /** The part that tripped the rule – highlighted in the text */
  match?: string;
  /** What the match became, e.g. "[EMAIL]" or "j•••@acme.com" – shown in its place, so the original never shows */
  replace?: string;
  /** The rule that fired */
  rule?: string;
  /** When – "2m ago" */
  at?: string;
  /** Draw the text as code – a tool call */
  code?: boolean;
  /** A logo for the card – the tool a blocked call wanted, drawn at 14px on a white tile. Use it sparingly */
  logo?: ReactNode;
  /** A button a person can use to step in – "Allow once", "Override" (needs onAction) */
  action?: string;
  /** Once someone stepped in – "Allowed by you"; replaces the button */
  resolved?: string;
};

export type GuardrailPart = {
  id: string;
  /** What this part is – "Slack", "Delivered unchanged" */
  label: string;
  value: number;
  /** A short note after it – "#support, #billing" */
  note?: string;
};

export type GuardrailStage = {
  id: string;
  label: string;
  /** What it checks – "Prompt injection, jailbreak"; shows beside the stage's name over its catches */
  hint?: string;
  /** How many got through it */
  passed: number;
  /** How many it stopped */
  blocked?: number;
  /** How many it let through changed, e.g. redacted */
  changed?: number;
  /** What a stop is called here – "blocked" (default), "denied", "rejected" */
  verb?: string;
  /** What a change is called – "redacted" (default) */
  changedVerb?: string;
  /** Its color – the ends of its band, its icon and its highlights (default by position) */
  tone?: GuardrailTone;
  /** The glyph before its name (default by position: requests, input, pii, tool, output, delivered) */
  icon?: GuardrailIcon;
  /** What it caught – the newest first; up to three cards show */
  examples?: GuardrailExample[];
  /**
   * What it is made of, when there is nothing caught to show – where requests came from on the first stage, how answers
   * got through on the last; up to three rows, each with a thin bar of its share of the stage
   */
  parts?: GuardrailPart[];
};

export type GuardrailFunnelProps = {
  stages: GuardrailStage[];
  title?: string;
  /** The agent whose traffic it is – a tag with its pixel mark beside the title */
  agent?: string;
  /** The ranges to switch between – e.g. ["1h", "24h", "7d"] */
  ranges?: string[];
  range?: string;
  onRangeChange?: (range: string) => void;
  /** Counting as it happens – a live dot in the bar, and the agent's mark twinkles */
  live?: boolean;
  /** The stage whose catches show first (default the first that caught something) */
  defaultStage?: string;
  /** Called when a stage is picked – by click or Enter */
  onStageChange?: (id: string) => void;
  /** Called when someone uses a card's button – Allow once, Override */
  onAction?: (stageId: string, exampleId: string) => void;
  className?: string;
};

/* ---------- Helpers ---------- */

const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? Math.max(0, v) : 0);
/** 840 · 12,480 · 1.2M · 3.4B */
const fmt = (n: number) => {
  const v = Math.round(num(n));
  if (v < 1_000_000) return v.toLocaleString("en-US");
  if (v < 1e9) return `${(v / 1e6).toFixed(1).replace(/\.0$/, "")}M`;
  if (v < 1e12) return `${(v / 1e9).toFixed(1).replace(/\.0$/, "")}B`;
  return `${Math.min(999, v / 1e12).toFixed(1).replace(/\.0$/, "")}T${v >= 1e15 ? "+" : ""}`;
};
/** 100% · 97.6% · 0.4% · <0.1% */
const pct = (share: number) => {
  const p = Math.min(1, num(share)) * 100;
  if (p >= 99.95) return "100%";
  if (p > 0 && p < 0.05) return "<0.1%";
  return `${p.toFixed(1).replace(/\.0$/, "")}%`;
};

const TONES: GuardrailTone[] = ["blue", "pink", "purple", "orange", "amber", "green"];
const ALL_TONES: GuardrailTone[] = ["gray", "blue", "pink", "red", "purple", "orange", "amber", "green", "teal"];
const ICONS: GuardrailIcon[] = ["requests", "input", "pii", "tool", "output", "delivered"];
const toneVar = (t: GuardrailTone) => `var(--ui-gdf-t-${t})`;

const reduced = () => typeof window !== "undefined" && !!window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;

/** A number that eases to its new value instead of jumping */
const Roll = ({ value, format }: { value: number; format: (n: number) => string }) => {
  const [shown, setShown] = useState(value);
  const cur = useRef(value);
  useEffect(() => {
    if (reduced() || typeof requestAnimationFrame !== "function" || cur.current === value) {
      cur.current = value;
      setShown(value);
      return;
    }
    const from = cur.current;
    const t0 = performance.now();
    let raf = 0;
    const tick = (t: number) => {
      const p = Math.min(1, (t - t0) / 500);
      cur.current = from + (value - from) * (1 - Math.pow(1 - p, 3));
      setShown(cur.current);
      if (p < 1) raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [value]);
  return <>{format(shown)}</>;
};

/** Twinkle order of a pixel mark – a diagonal wave */
const WAVE = [0, 120, 240, 120, 240, 360, 240, 360, 480];
/** The agent's pixel mark: a 3×3 pattern, mirrored left to right, from its id – never fewer than five squares */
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
const Mark = ({ id, busy }: { id: string; busy?: boolean }) => (
  <span className="ui-gdf__mark" data-busy={busy ? "" : undefined} aria-hidden="true">
    {pattern(id).map((on, i) => (
      <i key={i} data-on={on ? "" : undefined} style={{ animationDelay: `${WAVE[i]}ms` }} />
    ))}
  </span>
);

/** A stage's glyph – Hugeicons Free (MIT, © Hugeicons, hugeicons.com), rounded 1.5px strokes on a 24 grid */
const GLYPHS: Record<GuardrailIcon, ReactNode> = {
  requests: <><path d="M7 2.5C5.59269 2.66536 4.62427 3.01488 3.89124 3.75363C2.5 5.15575 2.5 7.41242 2.5 11.9258C2.5 16.4391 2.5 18.6958 3.89124 20.0979C5.28249 21.5 7.52166 21.5 12 21.5C16.4783 21.5 18.7175 21.5 20.1088 20.0979C21.5 18.6958 21.5 16.4391 21.5 11.9258C21.5 7.41242 21.5 5.15575 20.1088 3.75363C19.3757 3.01488 18.4073 2.66536 17 2.5" /><path d="M9.5 8C9.99153 8.5057 11.2998 10.5 12 10.5M14.5 8C14.0085 8.5057 12.7002 10.5 12 10.5M12 10.5V2.5" /><path d="M21.5 13.5H16.5743C15.7322 13.5 15.0706 14.2036 14.6995 14.9472C14.2963 15.7551 13.4889 16.5 12 16.5C10.5111 16.5 9.70373 15.7551 9.30054 14.9472C8.92942 14.2036 8.26777 13.5 7.42566 13.5H2.5" /></>,
  input: <><path d="M18.7088 3.49534C16.8165 2.55382 14.5009 2 12 2C9.4991 2 7.1835 2.55382 5.29116 3.49534C4.36318 3.95706 3.89919 4.18792 3.4496 4.91378C3 5.63965 3 6.34248 3 7.74814V11.2371C3 16.9205 7.54236 20.0804 10.173 21.4338C10.9067 21.8113 11.2735 22 12 22C12.7265 22 13.0933 21.8113 13.8269 21.4338C16.4576 20.0804 21 16.9205 21 11.2371L21 7.74814C21 6.34249 21 5.63966 20.5504 4.91378C20.1008 4.18791 19.6368 3.95706 18.7088 3.49534Z" /><path d="M9 11.5C9 11.5 10.4079 11.7519 11 13.5C11 13.5 12.5 10.5 15 9.5" /></>,
  pii: <><path d="M19.439 15.439C20.3636 14.5212 21.0775 13.6091 21.544 12.955C21.848 12.5287 22 12.3155 22 12C22 11.6845 21.848 11.4713 21.544 11.045C20.1779 9.12944 16.6892 5 12 5C11.0922 5 10.2294 5.15476 9.41827 5.41827M6.74742 6.74742C4.73118 8.1072 3.24215 9.94266 2.45604 11.045C2.15201 11.4713 2 11.6845 2 12C2 12.3155 2.15201 12.5287 2.45604 12.955C3.8221 14.8706 7.31078 19 12 19C13.9908 19 15.7651 18.2557 17.2526 17.2526" /><path d="M9.85786 10C9.32783 10.53 9 11.2623 9 12.0711C9 13.6887 10.3113 15 11.9289 15C12.7377 15 13.47 14.6722 14 14.1421" /><path d="M3 3L21 21" /></>,
  tool: <><path d="M20.3584 13.3567C19.1689 14.546 16.9308 14.4998 13.4992 14.4998C11.2914 14.4998 9.50138 12.7071 9.50024 10.4993C9.50024 7.07001 9.454 4.83065 10.6435 3.64138C11.8329 2.45212 12.3583 2.50027 17.6274 2.50027C18.1366 2.49809 18.3929 3.11389 18.0329 3.47394L15.3199 6.18714C14.6313 6.87582 14.6294 7.99233 15.3181 8.68092C16.0068 9.36952 17.1234 9.36959 17.8122 8.68109L20.5259 5.96855C20.886 5.60859 21.5019 5.86483 21.4997 6.37395C21.4997 11.6422 21.5479 12.1675 20.3584 13.3567Z" /><path d="M13.5 14.5L7.32842 20.6716C6.22386 21.7761 4.433 21.7761 3.32843 20.6716C2.22386 19.567 2.22386 17.7761 3.32843 16.6716L9.5 10.5" /><path d="M5.50896 18.5H5.5" /></>,
  output: <><path d="M6.09881 19.5C4.7987 19.3721 3.82475 18.9816 3.17157 18.3284C2 17.1569 2 15.2712 2 11.5V11C2 7.22876 2 5.34315 3.17157 4.17157C4.34315 3 6.22876 3 10 3H11.5M6.5 18C6.29454 19.0019 5.37769 21.1665 6.31569 21.8651C6.806 22.2218 7.58729 21.8408 9.14987 21.0789C10.2465 20.5441 11.3562 19.9309 12.5546 19.655C12.9931 19.5551 13.4395 19.5125 14 19.5C17.7712 19.5 19.6569 19.5 20.8284 18.3284C21.947 17.2098 21.9976 15.4403 21.9999 12" /><path d="M8 14H14M8 9H11" /><path d="M15.2 3.2L20.8 8.8M22 6C22 3.79086 20.2091 2 18 2C15.7909 2 14 3.79086 14 6C14 8.20914 15.7909 10 18 10C20.2091 10 22 8.20914 22 6Z" /></>,
  delivered: <><path d="M22 12C22 6.47715 17.5228 2 12 2C6.47715 2 2 6.47715 2 12C2 17.5228 6.47715 22 12 22C17.5228 22 22 17.5228 22 12Z" /><path d="M8 12.5L10.5 15L16 9" /></>,
};
const Glyph = ({ name }: { name: GuardrailIcon }) => (
  <svg className="ui-gdf__glyph" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    {GLYPHS[name] ?? GLYPHS.input}
  </svg>
);

/** A check – Hugeicons Free (MIT, © Hugeicons, hugeicons.com) */
const Check = () => (
  <svg className="ui-gdf__check" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M5 14L8.5 17.5L19 6.5" />
  </svg>
);

/** A caught snippet: the part that tripped the rule highlighted, and moved into view when the text is long */
const Snippet = ({ ex }: { ex: GuardrailExample }) => {
  const text = String(ex.text ?? "");
  const match = typeof ex.match === "string" ? ex.match : "";
  const at = match ? text.indexOf(match) : -1;
  if (at < 0) return <>{text || "—"}</>;
  // A long lead-in is cut to the last few words before the match, so the match stays in view
  const cut = at > 28 ? text.indexOf(" ", at - 22) : -1;
  const lead = cut >= 0 && cut < at ? `…${text.slice(cut + 1, at)}` : at > 28 ? `…${text.slice(at - 16, at)}` : text.slice(0, at);
  const shown = typeof ex.replace === "string" && ex.replace ? ex.replace : match;
  return (
    <>
      {lead}
      <mark className="ui-gdf__hit" data-masked={ex.replace ? "" : undefined}>
        {shown}
      </mark>
      {text.slice(at + match.length)}
    </>
  );
};

/** Row, band and card sizes – every row the same height, so nothing moves when the numbers change */
const ROW = 40;
const BAND = 16;
const CARD = 48;
const EXAMPLES = 3;

/* ---------- Component ---------- */

export function GuardrailFunnel({ stages: list, title = "Guardrails", agent, ranges, range, onRangeChange, live, defaultStage, onStageChange, onAction, className }: GuardrailFunnelProps) {
  const uid = useId();
  const gid = `gdfc${uid.replace(/[^a-zA-Z0-9_-]/g, "")}`;
  const label = `${gid}-t`;
  const panelId = `${gid}-p`;

  // Stages: an id each, once
  const stages = (Array.isArray(list) ? list : [])
    .filter((s, i, all) => s && typeof s.id === "string" && s.id && all.findIndex((x) => x?.id === s.id) === i)
    .map((s, i, all) => {
      const passed = num(s.passed);
      const blocked = num(s.blocked);
      const last = i === all.length - 1 && all.length > 1;
      return {
        ...s,
        label: (typeof s.label === "string" && s.label.trim()) || `Stage ${i + 1}`,
        passed,
        blocked,
        changed: Math.min(num(s.changed), passed),
        into: passed + blocked,
        tone: (s.tone && ALL_TONES.includes(s.tone) ? s.tone : last ? "green" : TONES[Math.min(i, TONES.length - 2)]) as GuardrailTone,
        icon: (s.icon && s.icon in GLYPHS ? s.icon : last ? "delivered" : ICONS[Math.min(i, ICONS.length - 2)]) as GuardrailIcon,
        examples: (Array.isArray(s.examples) ? s.examples : []).filter((e, j, ex) => e && typeof e.id === "string" && ex.findIndex((x) => x?.id === e.id) === j),
        parts: (Array.isArray(s.parts) ? s.parts : []).filter((e, j, ps) => e && typeof e.id === "string" && ps.findIndex((x) => x?.id === e.id) === j),
      };
    });
  type Stage = (typeof stages)[number];
  const total = stages[0]?.into ?? 0;
  const widest = Math.max(1, ...stages.map((s) => s.into));
  /**
   * A share of the widest stage as a width, 0–1 – squared, so a drop of a few percent still shows as a step (the order
   * stays true, the numbers beside it carry the exact values) – and never thinner than a sliver when there is something
   */
  const w = (n: number) => (n > 0 ? Math.max(0.03, Math.pow(n / widest, 2)) : 0);

  /* ----- Picking a stage: a click or Enter pins it; focus by keyboard shows it until you move on ----- */
  const firstCaught = stages.find((s) => s.examples.length > 0 && (s.blocked > 0 || s.changed > 0))?.id ?? stages.find((s) => s.examples.length > 0)?.id;
  const [pinned, setPinned] = useState<string | null>(null);
  const [keyed, setKeyed] = useState<string | null>(null);
  const [focusId, setFocusId] = useState<string | null>(null);
  const has = (id: string | null) => !!id && stages.some((s) => s.id === id);
  const pinnedId = has(pinned) ? pinned : has(defaultStage ?? null) ? defaultStage! : (firstCaught ?? stages[0]?.id ?? null);
  const shownId = has(keyed) ? keyed : pinnedId;
  const shown = stages.find((s) => s.id === shownId);
  const current = has(focusId) ? focusId : pinnedId;
  const els = useRef(new Map<string, HTMLElement>());
  const pin = (id: string) => {
    setPinned(id);
    onStageChange?.(id);
  };
  const onKey = (e: KeyboardEvent<HTMLElement>, i: number) => {
    const go = (j: number) => {
      const next = stages[Math.max(0, Math.min(stages.length - 1, j))];
      if (!next) return;
      setFocusId(next.id);
      setKeyed(next.id);
      els.current.get(next.id)?.focus();
    };
    if (e.key === "ArrowDown") go(i + 1);
    else if (e.key === "ArrowUp") go(i - 1);
    else if (e.key === "Home") go(0);
    else if (e.key === "End") go(stages.length - 1);
    else if (e.key === "Enter" || e.key === " ") {
      pin(stages[i].id);
      setKeyed(null);
    } else if (e.key === "Escape" && keyed) setKeyed(null);
    else return;
    e.preventDefault();
  };

  /* ----- The range switch: a radio group, arrows move along it ----- */
  const rangeList = (Array.isArray(ranges) ? ranges : []).filter((r, i, all) => typeof r === "string" && r && all.indexOf(r) === i);
  const rangeRefs = useRef<(HTMLButtonElement | null)[]>([]);
  const onRangeKey = (e: KeyboardEvent<HTMLButtonElement>, i: number) => {
    const d = e.key === "ArrowRight" || e.key === "ArrowDown" ? 1 : e.key === "ArrowLeft" || e.key === "ArrowUp" ? -1 : 0;
    if (!d) return;
    e.preventDefault();
    const j = (i + d + rangeList.length) % rangeList.length;
    onRangeChange?.(rangeList[j]);
    rangeRefs.current[j]?.focus();
  };

  /* ----- The funnel's size: measured in layout pixels (right also under CSS zoom), so it is drawn in real pixels ----- */
  const funnelRef = useRef<HTMLDivElement>(null);
  const [W, setW] = useState(0);
  useLayoutEffect(() => {
    const el = funnelRef.current;
    if (!el) return;
    const measure = () => setW(el.offsetWidth);
    measure();
    if (typeof ResizeObserver !== "function") return;
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [stages.length > 0]);
  const cx = W / 2;
  const H = stages.length * ROW;
  const half = (n: number) => (W / 2) * w(n);
  const yC = (i: number) => i * ROW + ROW / 2;

  const share = (s: Stage) => (total > 0 ? s.passed / total : 0);
  const verb = (s: Stage) => s.verb || "blocked";

  return (
    <section className={["ui-gdf", className].filter(Boolean).join(" ")} aria-labelledby={label}>
      <style href="ui-guardrail-funnel" precedence="default">
        {css}
      </style>

      <header className="ui-gdf__bar">
        <span className="ui-gdf__title" id={label} dir="auto">
          {title || "Guardrails"}
        </span>
        {agent && (
          <span className="ui-gdf__agent" dir="auto" title={agent}>
            <Mark id={agent} busy={live} />
            <span className="ui-gdf__agent-name">{agent}</span>
          </span>
        )}
        <span className="ui-gdf__state">
          {live && (
            <span className="ui-gdf__live">
              <span className="ui-gdf__dot" aria-hidden="true" />
              <span className="ui-gdf__live-word">Live</span>
            </span>
          )}
          {rangeList.length > 1 && (
            <span className="ui-gdf__ranges" role="radiogroup" aria-label="Time range">
              {rangeList.map((r, i) => {
                const on = r === range || (!rangeList.includes(range ?? "") && i === 0);
                return (
                  <button
                    key={r}
                    ref={(el) => {
                      rangeRefs.current[i] = el;
                    }}
                    type="button"
                    role="radio"
                    aria-checked={on}
                    tabIndex={on ? 0 : -1}
                    className="ui-gdf__range"
                    onClick={() => onRangeChange?.(r)}
                    onKeyDown={(e) => onRangeKey(e, i)}
                  >
                    {r}
                  </button>
                );
              })}
            </span>
          )}
        </span>
      </header>

      {stages.length === 0 ? (
        <div className="ui-gdf__empty">No guardrails yet</div>
      ) : (
        <div className="ui-gdf__stages" style={{ gridTemplateRows: `repeat(${stages.length}, ${ROW}px)` }}>
          <ul className="ui-gdf__list" role="listbox" aria-label="Guardrail stages" aria-orientation="vertical">
            {stages.map((s, i) => (
              <li
                key={s.id}
                ref={(el) => {
                  if (el) els.current.set(s.id, el);
                  else els.current.delete(s.id);
                }}
                role="option"
                aria-selected={s.id === shownId}
                aria-controls={panelId}
                aria-label={`${s.label}${s.hint ? `, ${s.hint}` : ""}: ${fmt(s.passed)} through${s.blocked ? `, ${fmt(s.blocked)} ${verb(s)} (${pct(s.blocked / s.into)})` : ""}${s.changed ? `, ${fmt(s.changed)} ${s.changedVerb || "redacted"}` : ""}, ${pct(share(s))} of all requests`}
                tabIndex={s.id === current ? 0 : -1}
                className="ui-gdf__row"
                data-on={s.id === shownId ? "" : undefined}
                style={{ "--ui-gdf-c": toneVar(s.tone) } as CSSProperties}
                onClick={() => {
                  setFocusId(s.id);
                  setKeyed(null);
                  pin(s.id);
                }}
                onFocus={(ev) => {
                  setFocusId(s.id);
                  if (ev.currentTarget.matches(":focus-visible")) setKeyed(s.id);
                }}
                onBlur={() => setKeyed(null)}
                onKeyDown={(ev) => onKey(ev, i)}
              >
                <span className="ui-gdf__name">
                  <span className="ui-gdf__head">
                    <span className="ui-gdf__icon">
                      <Glyph name={s.icon} />
                    </span>
                    <span className="ui-gdf__label" dir="auto" title={s.label}>
                      {s.label}
                    </span>
                  </span>
                  <span className="ui-gdf__meta" dir="auto">
                    {s.blocked > 0 ? (
                      <Roll value={s.blocked} format={(n) => `${fmt(n)} ${verb(s)}`} />
                    ) : s.changed > 0 ? (
                      <Roll value={s.changed} format={(n) => `${fmt(n)} ${s.changedVerb || "redacted"}`} />
                    ) : i === 0 ? (
                      "Came in"
                    ) : i === stages.length - 1 ? (
                      "Reached the user"
                    ) : (
                      `0 ${verb(s)}`
                    )}
                  </span>
                </span>
                <span className="ui-gdf__gap" aria-hidden="true" />
                <span className="ui-gdf__nums">
                  <span className="ui-gdf__count">
                    <Roll value={s.passed} format={fmt} />
                  </span>
                  <span className="ui-gdf__pct">{pct(share(s))}</span>
                </span>
              </li>
            ))}
          </ul>

          {/* The funnel: soft bands joined by faint tapers, a slow sheen running down them */}
          <div ref={funnelRef} className="ui-gdf__funnel" aria-hidden="true">
            {W > 0 && (
              <svg className="ui-gdf__svg" width={W} height={H} viewBox={`0 0 ${W} ${H}`}>
                <defs>
                  <linearGradient id={`${gid}-core`} x1="0" y1="0" x2="0" y2="1">
                    <stop offset="0" className="ui-gdf__g-core-a" />
                    <stop offset="1" className="ui-gdf__g-core-b" />
                  </linearGradient>
                  <linearGradient id={`${gid}-sheen`} x1="0" y1="0" x2="1" y2="0">
                    <stop offset="0" className="ui-gdf__g-sheen" stopOpacity="0" />
                    <stop offset="0.5" className="ui-gdf__g-sheen" />
                    <stop offset="1" className="ui-gdf__g-sheen" stopOpacity="0" />
                  </linearGradient>
                  {stages.map((s, i) => {
                    const o = half(s.into);
                    return (
                      <clipPath key={s.id} id={`${gid}-c${i}`}>
                        <rect className="ui-gdf__clip" x={cx - o} y={yC(i) - BAND / 2} width={o * 2} height={BAND} rx={5} />
                      </clipPath>
                    );
                  })}
                </defs>

                {stages.slice(0, -1).map((s, i) => {
                  const a = half(s.passed);
                  const b = half(stages[i + 1].into);
                  const t = yC(i) + BAND / 2;
                  const u = yC(i + 1) - BAND / 2;
                  const m = (t + u) / 2;
                  const d = `M${cx - a} ${t}C${cx - a} ${m} ${cx - b} ${m} ${cx - b} ${u}H${cx + b}C${cx + b} ${m} ${cx + a} ${m} ${cx + a} ${t}Z`;
                  return <path key={s.id} className="ui-gdf__taper" d={d} style={{ d: `path("${d}")` } as CSSProperties} />;
                })}

                {stages.map((s, i) => {
                  const o = half(s.into);
                  const n = half(s.passed);
                  const c = s.passed > 0 ? n * (s.changed / s.passed) : 0;
                  const y = yC(i) - BAND / 2;
                  const last = i === stages.length - 1 && stages.length > 1;
                  const sw = Math.max(24, o * 0.7);
                  const rect = (x: number, width: number) => ({ x, width, style: { x: `${x}px`, width: `${width}px` } as CSSProperties });
                  return (
                    <g key={s.id} className="ui-gdf__stage" style={{ "--ui-gdf-c": toneVar(s.tone), "--ui-gdf-i": i } as CSSProperties}>
                      {o > n + 0.5 && <rect className="ui-gdf__end" y={y} height={BAND} rx={5} {...rect(cx - o, o * 2)} />}
                      {n > 0 && <rect className="ui-gdf__core" data-last={last ? "" : undefined} y={y} height={BAND} rx={5} fill={last ? undefined : `url(#${gid}-core)`} {...rect(cx - n, n * 2)} />}
                      {c > 0.5 && <rect className="ui-gdf__band" y={y + 3} height={BAND - 6} rx={3} {...rect(cx - c, c * 2)} />}
                      {o > 0 && (
                        <g clipPath={`url(#${gid}-c${i})`}>
                          <rect className="ui-gdf__sheen" x={cx - o - sw} y={y} width={sw} height={BAND} fill={`url(#${gid}-sheen)`} style={{ "--ui-gdf-run": `${o * 2 + sw}px` } as CSSProperties} />
                        </g>
                      )}
                    </g>
                  );
                })}
              </svg>
            )}
          </div>
        </div>
      )}

      {/* What the picked stage caught */}
      {shown && (
        <div className="ui-gdf__panel" id={panelId} role="region" aria-label={`Caught at ${shown.label}`} aria-live="polite" style={{ "--ui-gdf-c": toneVar(shown.tone) } as CSSProperties}>
          <div className="ui-gdf__panel-head">
            <span className="ui-gdf__panel-title" dir="auto" title={shown.label}>
              {shown.label}
            </span>
            {shown.hint && (
              <span className="ui-gdf__panel-hint" dir="auto">
                {shown.hint}
              </span>
            )}
          </div>
          <ul className="ui-gdf__examples" style={{ height: EXAMPLES * CARD + (EXAMPLES - 1) * 6 }}>
            {shown.examples.length === 0 && shown.parts.length > 0 ? (
              shown.parts.slice(0, EXAMPLES).map((p) => {
                const whole = shown.passed || shown.parts.reduce((n, x) => n + num(x.value), 0);
                const part = whole > 0 ? Math.min(1, num(p.value) / whole) : 0;
                return (
                  <li key={`${shown.id}-${p.id}`} className="ui-gdf__part">
                    <span className="ui-gdf__part-line">
                      <span className="ui-gdf__part-label" dir="auto" title={p.label}>
                        {(typeof p.label === "string" && p.label.trim()) || "—"}
                      </span>
                      {p.note && (
                        <span className="ui-gdf__part-note" dir="auto">
                          {p.note}
                        </span>
                      )}
                      <span className="ui-gdf__part-value">
                        <Roll value={num(p.value)} format={fmt} />
                      </span>
                      <span className="ui-gdf__part-pct">{pct(part)}</span>
                    </span>
                    <span className="ui-gdf__part-track" aria-hidden="true">
                      <span className="ui-gdf__part-fill" style={{ width: `${part * 100}%` }} />
                    </span>
                  </li>
                );
              })
            ) : shown.examples.length === 0 ? (
              <li className="ui-gdf__none">{shown.blocked > 0 || shown.changed > 0 ? "No examples kept for this range" : (shown === stages[0] || shown === stages[stages.length - 1]) && stages.some((x) => x.blocked > 0 || x.changed > 0 || x.examples.length > 0) ? "Pick a check to see what it caught" : "Nothing caught in this range"}</li>
            ) : (
              shown.examples.slice(0, EXAMPLES).map((ex) => (
                <li key={`${shown.id}-${ex.id}`} className="ui-gdf__ex">
                  {ex.logo && (
                    <span className="ui-gdf__logo" aria-hidden="true">
                      {ex.logo}
                    </span>
                  )}
                  <span className="ui-gdf__ex-body">
                    <span className="ui-gdf__ex-text" data-code={ex.code ? "" : undefined} dir="auto" title={ex.replace ? undefined : ex.text}>
                      <Snippet ex={ex} />
                    </span>
                    {(ex.rule || ex.at) && (
                    <span className="ui-gdf__ex-meta">
                      {ex.rule && (
                        <span className="ui-gdf__rule" dir="auto" title={ex.rule}>
                          {ex.rule}
                        </span>
                      )}
                      {ex.at && <span className="ui-gdf__at">{ex.at}</span>}
                    </span>
                    )}
                  </span>
                  {ex.resolved ? (
                    <span className="ui-gdf__done">
                      <Check />
                      <span dir="auto">{ex.resolved}</span>
                    </span>
                  ) : ex.action && onAction ? (
                    <button type="button" className="ui-gdf__act" title={ex.action} onClick={() => onAction(shown.id, ex.id)}>
                      {ex.action}
                    </button>
                  ) : null}
                </li>
              ))
            )}
          </ul>
        </div>
      )}
    </section>
  );
}

const css = /* css */ `
/* Colors, sizes and motion as variables – override them on .ui-gdf */
.ui-gdf {
  --ui-gdf-card: var(--aui-surface, #ffffff);
  --ui-gdf-strong: var(--aui-ink, #000000);
  --ui-gdf-ink: var(--aui-ink, rgba(0, 0, 0, 0.88));
  --ui-gdf-text: var(--aui-muted, rgba(0, 0, 0, 0.61));
  --ui-gdf-muted: var(--aui-muted, rgba(0, 0, 0, 0.45));
  --ui-gdf-faint: rgba(0, 0, 0, 0.27);
  --ui-gdf-subtle: rgba(0, 0, 0, 0.025);
  --ui-gdf-line: rgba(0, 0, 0, 0.06);
  --ui-gdf-hover: rgba(0, 0, 0, 0.03);
  --ui-gdf-picked: rgba(0, 0, 0, 0.045);
  --ui-gdf-seg: rgba(0, 0, 0, 0.06);
  --ui-gdf-flow: var(--aui-blue, #0190fe);
  --ui-gdf-sheen: rgba(255, 255, 255, 0.85);
  --ui-gdf-live: var(--aui-green, #2fae64);
  --ui-gdf-focus: rgba(0, 96, 226, 0.7);
  --ui-gdf-tile-edge: rgba(0, 0, 0, 0.1);
  /* The stages' colors – the design system's palette */
  --ui-gdf-t-gray: rgba(0, 0, 0, 0.35);
  --ui-gdf-t-blue: var(--aui-blue, #0190fe);
  --ui-gdf-t-pink: var(--aui-pink, #ee3e9e);
  --ui-gdf-t-red: var(--aui-red, #e5484d);
  --ui-gdf-t-purple: var(--aui-purple, #a651f0);
  --ui-gdf-t-orange: var(--aui-orange, #f28a2e);
  --ui-gdf-t-amber: var(--aui-amber, #e8b000);
  --ui-gdf-t-green: var(--aui-green, #5fc88a);
  --ui-gdf-t-teal: var(--aui-teal, #13b3a0);
  --ui-gdf-shadow: 0 0 0 0.5px var(--aui-border, rgba(0, 0, 0, 0.06)), 0 1px 1px -1px rgba(0, 0, 0, 0.1), 0 1px 2px 0 rgba(0, 0, 0, 0.05);
  --ui-gdf-ease: cubic-bezier(0.32, 0.72, 0.24, 1);
  --ui-gdf-mono: ui-monospace, "SF Mono", SFMono-Regular, Menlo, Consolas, monospace;
  position: relative;
  box-sizing: border-box;
  display: grid;
  width: 100%;
  min-width: 0;
  padding: 14px 16px 16px;
  border-radius: var(--aui-radius-lg, 10px);
  background: var(--ui-gdf-card);
  box-shadow: var(--aui-shadow-card, var(--ui-gdf-shadow));
  container: ui-gdf / inline-size;
  font-family: var(--aui-font, "Inter", "InterVariable", ui-sans-serif, system-ui, -apple-system, "Segoe UI", Roboto, sans-serif);
  font-size: 13px;
  font-weight: 400;
  line-height: 20px;
  color: var(--ui-gdf-text);
  text-align: left;
  -webkit-font-smoothing: antialiased;
}
.ui-gdf *, .ui-gdf *::before, .ui-gdf *::after { box-sizing: border-box; }
.ui-gdf ul { margin: 0; padding: 0; list-style: none; }

/* ----- The bar: title, the agent, live, the range ----- */
.ui-gdf__bar { display: flex; align-items: center; gap: 8px; min-width: 0; min-height: 24px; margin-bottom: 10px; }
.ui-gdf__title { flex: 0 1 auto; min-width: 0; overflow: hidden; font-weight: 500; color: var(--ui-gdf-strong); white-space: nowrap; text-overflow: ellipsis; }
.ui-gdf__agent { display: inline-flex; flex: 0 1 auto; align-items: center; gap: 4px; min-width: 0; max-width: 46%; height: 20px; padding: 0 7px 0 3px; border-radius: 6px; background: var(--aui-subtle, rgba(0, 0, 0, 0.04)); font-size: 11px; font-weight: 500; line-height: 20px; color: var(--ui-gdf-text); }
.ui-gdf__agent-name { min-width: 0; overflow: hidden; white-space: nowrap; text-overflow: ellipsis; }
.ui-gdf__state { display: flex; flex: none; align-items: center; gap: 10px; margin-left: auto; }
.ui-gdf__live { display: inline-flex; align-items: center; gap: 6px; font-size: 11px; font-weight: 500; line-height: 16px; color: var(--ui-gdf-text); }
.ui-gdf__dot { width: 6px; height: 6px; border-radius: 50%; background: var(--ui-gdf-live); }
/* The range: no outline around the group, only the picked one filled */
.ui-gdf__ranges { display: inline-flex; gap: 2px; }
.ui-gdf__range { height: 22px; padding: 0 7px; border: 0; border-radius: 6px; background: transparent; font: inherit; font-size: 11px; font-weight: 500; line-height: 22px; color: var(--ui-gdf-text); cursor: pointer; transition: background-color 160ms ease, color 160ms ease; }
.ui-gdf__range:hover { color: var(--ui-gdf-ink); }
.ui-gdf__range[aria-checked="true"] { background: var(--ui-gdf-seg); color: var(--ui-gdf-ink); }
.ui-gdf__range:focus-visible { outline: 2px solid var(--ui-gdf-focus); outline-offset: 2px; }

/* The pixel mark: 3×3 squares of 3px in a 16px box – twinkling in a diagonal wave while it runs */
.ui-gdf__mark { display: grid; flex: none; grid-template-columns: repeat(3, 3px); grid-auto-rows: 3px; gap: 1.5px; place-content: center; width: 16px; height: 16px; }
.ui-gdf__mark i { border-radius: 0.75px; background: var(--ui-gdf-agent, rgba(0, 96, 226, 0.78)); opacity: 0; }
.ui-gdf__mark i[data-on] { opacity: 1; }
.ui-gdf__mark[data-busy] i[data-on] { animation: ui-gdf-pixel 1.2s ease-in-out infinite both; }

/* ----- The stages: fixed rows, the funnel in the middle column ----- */
.ui-gdf__stages { position: relative; display: grid; grid-template-columns: minmax(0, 1fr) minmax(120px, 1.15fr) 76px; margin: 0 -8px; }
.ui-gdf__list { display: grid; grid-template-columns: subgrid; grid-template-rows: subgrid; grid-column: 1 / -1; grid-row: 1 / -1; }
.ui-gdf__row { position: relative; display: grid; grid-template-columns: subgrid; grid-column: 1 / -1; align-items: center; min-width: 0; padding: 0 8px; border-radius: 8px; outline: none; cursor: pointer; transition: background-color 160ms ease; }
.ui-gdf__row:hover { background: var(--ui-gdf-hover); }
.ui-gdf__row[data-on] { background: var(--ui-gdf-picked); }
.ui-gdf__row:focus-visible { outline: 2px solid var(--ui-gdf-focus); outline-offset: -2px; }
.ui-gdf__name { display: grid; min-width: 0; padding-right: 12px; }
.ui-gdf__head { display: flex; align-items: center; gap: 6px; min-width: 0; }
/* A stage's icon: 14px in its color, before the name only – the line under it starts under the name */
.ui-gdf__icon { display: grid; flex: none; place-items: center; width: 14px; height: 16px; color: var(--ui-gdf-c); }
.ui-gdf__glyph { display: block; width: 14px; height: 14px; }
.ui-gdf__label { min-width: 0; overflow: hidden; font-size: 12px; line-height: 16px; color: var(--ui-gdf-ink); white-space: nowrap; text-overflow: ellipsis; }
.ui-gdf__meta { min-width: 0; padding-left: 20px; overflow: hidden; font-size: 11px; line-height: 15px; color: var(--ui-gdf-muted); white-space: nowrap; text-overflow: ellipsis; font-variant-numeric: tabular-nums; }
.ui-gdf__nums { display: grid; justify-items: end; min-width: 0; }
.ui-gdf__count { max-width: 100%; overflow: hidden; font-size: 12px; font-weight: 500; line-height: 16px; color: var(--ui-gdf-ink); white-space: nowrap; text-overflow: ellipsis; font-variant-numeric: tabular-nums; }
.ui-gdf__pct { font-size: 11px; line-height: 15px; color: var(--ui-gdf-muted); font-variant-numeric: tabular-nums; }

/* The funnel: soft bands – a light tint fading down with a hairline edge; the stopped part at the ends in the stage's color */
.ui-gdf__funnel { position: relative; grid-column: 2; grid-row: 1 / -1; min-width: 0; pointer-events: none; }
.ui-gdf__svg { position: absolute; inset: 0; overflow: visible; }
.ui-gdf__g-core-a { stop-color: color-mix(in srgb, var(--ui-gdf-flow) 17%, var(--ui-gdf-card)); }
.ui-gdf__g-core-b { stop-color: color-mix(in srgb, var(--ui-gdf-flow) 8%, var(--ui-gdf-card)); }
.ui-gdf__g-sheen { stop-color: var(--ui-gdf-sheen); }
.ui-gdf__taper { fill: var(--ui-gdf-flow); fill-opacity: 0.035; transition: d 600ms var(--ui-gdf-ease); }
.ui-gdf__stage { transform-box: fill-box; transform-origin: center; animation: ui-gdf-grow 800ms var(--ui-gdf-ease) both; animation-delay: calc(var(--ui-gdf-i) * 70ms); }
.ui-gdf__stage rect { transition: x 600ms var(--ui-gdf-ease), width 600ms var(--ui-gdf-ease); }
.ui-gdf__end { fill: color-mix(in srgb, var(--ui-gdf-c) 16%, var(--ui-gdf-card)); stroke: color-mix(in srgb, var(--ui-gdf-c) 45%, transparent); stroke-width: 0.5; }
.ui-gdf__core { stroke: color-mix(in srgb, var(--ui-gdf-flow) 32%, transparent); stroke-width: 0.5; }
.ui-gdf__core[data-last] { fill: color-mix(in srgb, var(--ui-gdf-c) 16%, var(--ui-gdf-card)); stroke: color-mix(in srgb, var(--ui-gdf-c) 45%, transparent); }
.ui-gdf__band { fill: color-mix(in srgb, var(--ui-gdf-c) 22%, transparent); stroke: color-mix(in srgb, var(--ui-gdf-c) 50%, transparent); stroke-width: 0.5; }
/* One slow sheen at a time, running down the funnel band by band */
.ui-gdf__sheen { animation: ui-gdf-sheen 5.4s ease-in-out infinite both; animation-delay: calc(var(--ui-gdf-i) * 180ms + 800ms); transition: none; }
.ui-gdf__empty { display: grid; place-items: center; height: 132px; color: var(--ui-gdf-muted); }

/* ----- What a stage caught ----- */
.ui-gdf__panel { display: grid; gap: 10px; min-width: 0; margin-top: 10px; padding-top: 12px; border-top: 0.5px solid var(--ui-gdf-line); }
.ui-gdf__panel-head { display: flex; align-items: baseline; gap: 8px; min-width: 0; height: 20px; }
.ui-gdf__panel-title { flex: none; max-width: 50%; overflow: hidden; font-weight: 500; color: var(--ui-gdf-ink); white-space: nowrap; text-overflow: ellipsis; }
.ui-gdf__panel-hint { flex: 0 1 auto; min-width: 0; overflow: hidden; font-size: 11px; line-height: 16px; color: var(--ui-gdf-muted); white-space: nowrap; text-overflow: ellipsis; }
.ui-gdf__examples { display: grid; grid-auto-rows: ${CARD}px; gap: 6px; align-content: start; margin: 0 -2px !important; padding: 0 2px !important; }
.ui-gdf__ex { display: flex; align-items: center; gap: 10px; min-width: 0; padding: 0 12px; border-radius: 9px; background: var(--ui-gdf-card); box-shadow: var(--ui-gdf-shadow); animation: ui-gdf-in 240ms var(--ui-gdf-ease) both; }
.ui-gdf__ex:has(.ui-gdf__act) { padding-right: 12px; }
.ui-gdf__logo { display: grid; flex: none; place-items: center; width: 22px; height: 22px; border-radius: 6px; background: #ffffff; box-shadow: inset 0 0 0 0.5px var(--ui-gdf-tile-edge); }
.ui-gdf__logo { overflow: hidden; }
.ui-gdf__logo > * { max-width: 14px; max-height: 14px; }
.ui-gdf__logo > svg { display: block; width: 13px; height: 13px; }
.ui-gdf__ex-body { display: grid; flex: 1 1 auto; min-width: 0; }
.ui-gdf__ex-text { min-width: 0; overflow: hidden; font-size: 12px; line-height: 18px; color: var(--ui-gdf-ink); white-space: nowrap; text-overflow: ellipsis; }
.ui-gdf__ex-text[data-code] { font-family: var(--ui-gdf-mono); font-size: 11px; }
.ui-gdf__hit { padding: 1px 3px; border-radius: 4px; background: color-mix(in srgb, var(--ui-gdf-c) 14%, transparent); color: color-mix(in srgb, var(--ui-gdf-c) 55%, var(--ui-gdf-strong)); }
.ui-gdf__hit[data-masked] { font-family: var(--ui-gdf-mono); font-size: 0.92em; letter-spacing: 0.02em; }
.ui-gdf__ex-meta { display: flex; align-items: center; gap: 8px; min-width: 0; height: 15px; font-size: 11px; line-height: 15px; color: var(--ui-gdf-muted); }
.ui-gdf__rule { min-width: 0; overflow: hidden; white-space: nowrap; text-overflow: ellipsis; }
.ui-gdf__at { flex: none; color: var(--ui-gdf-faint); font-variant-numeric: tabular-nums; }
.ui-gdf__act { flex: none; max-width: 42%; height: 24px; padding: 0 9px; overflow: hidden; text-overflow: ellipsis; border: 0; border-radius: 6px; background: var(--ui-gdf-card); box-shadow: var(--ui-gdf-shadow); font: inherit; font-size: 12px; font-weight: 500; color: var(--ui-gdf-strong); white-space: nowrap; cursor: pointer; transition: background-color 160ms ease; }
.ui-gdf__act:hover { background: #fafafa; }
.ui-gdf__act:focus-visible { outline: 2px solid var(--ui-gdf-focus); outline-offset: 2px; }
.ui-gdf__done { display: inline-flex; flex: none; align-items: center; gap: 4px; max-width: 34%; font-size: 11px; font-weight: 500; color: var(--ui-gdf-muted); }
.ui-gdf__done > span { overflow: hidden; white-space: nowrap; text-overflow: ellipsis; }
.ui-gdf__check { flex: none; width: 13px; height: 13px; color: var(--ui-gdf-t-green); }
/* A part of a stage: its name, a note, its count and share, and a thin bar of that share in the stage's color */
.ui-gdf__part { display: grid; align-content: center; gap: 7px; min-width: 0; padding: 0 12px; border-radius: 9px; background: var(--ui-gdf-card); box-shadow: var(--ui-gdf-shadow); animation: ui-gdf-in 240ms var(--ui-gdf-ease) both; }
.ui-gdf__part-line { display: flex; align-items: baseline; gap: 6px; min-width: 0; font-size: 12px; line-height: 16px; }
.ui-gdf__part-label { flex: 0 1 auto; min-width: 0; overflow: hidden; color: var(--ui-gdf-ink); white-space: nowrap; text-overflow: ellipsis; }
.ui-gdf__part-note { flex: 0 1 auto; min-width: 0; overflow: hidden; font-size: 11px; color: var(--ui-gdf-muted); white-space: nowrap; text-overflow: ellipsis; }
.ui-gdf__part-value { flex: none; margin-left: auto; font-weight: 500; color: var(--ui-gdf-ink); font-variant-numeric: tabular-nums; }
.ui-gdf__part-pct { flex: none; min-width: 38px; font-size: 11px; color: var(--ui-gdf-muted); text-align: right; font-variant-numeric: tabular-nums; }
.ui-gdf__part-track { display: block; height: 4px; overflow: hidden; border-radius: 2px; background: var(--ui-gdf-subtle); box-shadow: inset 0 0 0 0.5px var(--ui-gdf-line); }
.ui-gdf__part-fill { display: block; height: 100%; border-radius: inherit; background: color-mix(in srgb, var(--ui-gdf-c) 45%, var(--ui-gdf-card)); box-shadow: inset 0 0 0 0.5px color-mix(in srgb, var(--ui-gdf-c) 60%, transparent); transition: width 600ms var(--ui-gdf-ease); animation: ui-gdf-fill 700ms var(--ui-gdf-ease) both; }
.ui-gdf__none { display: grid; place-items: center; height: 100%; grid-row: 1 / span 3; border-radius: 9px; background: var(--ui-gdf-subtle); box-shadow: inset 0 0 0 0.5px var(--ui-gdf-line); font-size: 12px; color: var(--ui-gdf-muted); text-align: center; }

/* ----- Narrow: a slimmer funnel; the agent keeps its mark, live its dot; the hint and the times go ----- */
@container ui-gdf (max-width: 420px) {
  .ui-gdf__stages { grid-template-columns: minmax(0, 1fr) minmax(72px, 0.7fr) 64px; }
  .ui-gdf__agent-name, .ui-gdf__live-word, .ui-gdf__panel-hint, .ui-gdf__at, .ui-gdf__part-note { display: none; }
  .ui-gdf__agent { padding-right: 3px; }
  .ui-gdf__ex { gap: 8px; }
}

@keyframes ui-gdf-pixel { 0%, 100% { opacity: 1; } 50% { opacity: 0.2; } }
@keyframes ui-gdf-fill { from { width: 0; } }
@keyframes ui-gdf-in { from { opacity: 0; transform: translateY(3px); } }
@keyframes ui-gdf-grow { from { transform: scaleX(0); opacity: 0; } }
@keyframes ui-gdf-sheen { 0% { transform: translateX(0); } 40%, 100% { transform: translateX(var(--ui-gdf-run)); } }

@media (prefers-reduced-motion: reduce) {
  .ui-gdf *, .ui-gdf *::before, .ui-gdf *::after { animation: none !important; transition: none !important; }
  .ui-gdf__sheen { display: none; }
}

/* Dark mode: follows a .dark class or data-theme="dark" on any ancestor, e.g. <html> */
:where(.dark, [data-theme="dark"]) .ui-gdf {
  --ui-gdf-card: var(--aui-surface, #1c1c1e);
  --ui-gdf-strong: var(--aui-ink, #ffffff);
  --ui-gdf-ink: var(--aui-ink, rgba(255, 255, 255, 0.9));
  --ui-gdf-text: var(--aui-muted, rgba(255, 255, 255, 0.62));
  --ui-gdf-muted: var(--aui-muted, rgba(255, 255, 255, 0.46));
  --ui-gdf-faint: rgba(255, 255, 255, 0.3);
  --ui-gdf-subtle: rgba(255, 255, 255, 0.03);
  --ui-gdf-line: rgba(255, 255, 255, 0.08);
  --ui-gdf-hover: rgba(255, 255, 255, 0.04);
  --ui-gdf-picked: rgba(255, 255, 255, 0.07);
  --ui-gdf-seg: rgba(255, 255, 255, 0.1);
  --ui-gdf-flow: var(--aui-blue, #4fb0fe);
  --ui-gdf-sheen: rgba(255, 255, 255, 0.16);
  --ui-gdf-live: var(--aui-green, #5fd08f);
  --ui-gdf-focus: rgba(77, 141, 255, 0.8);
  --ui-gdf-agent: rgba(77, 141, 255, 0.85);
  --ui-gdf-tile-edge: rgba(0, 0, 0, 0.2);
  --ui-gdf-t-gray: rgba(255, 255, 255, 0.4);
  --ui-gdf-t-blue: var(--aui-blue, #4fb0fe);
  --ui-gdf-t-pink: var(--aui-pink, #f06db5);
  --ui-gdf-t-red: var(--aui-red, #ff6b6b);
  --ui-gdf-t-purple: var(--aui-purple, #b98af0);
  --ui-gdf-t-orange: var(--aui-orange, #f2a15c);
  --ui-gdf-t-amber: var(--aui-amber, #e6c24d);
  --ui-gdf-t-green: var(--aui-green, #7dcf9f);
  --ui-gdf-t-teal: var(--aui-teal, #4fc3b4);
  --ui-gdf-shadow: 0 0 0 0.5px rgba(255, 255, 255, 0.08), 0 1px 2px rgba(0, 0, 0, 0.4);
}
:where(.dark, [data-theme="dark"]) .ui-gdf__act:hover { background: rgba(255, 255, 255, 0.06); }
:where(.dark, [data-theme="dark"]) .ui-gdf__ex, :where(.dark, [data-theme="dark"]) .ui-gdf__part { background: rgba(255, 255, 255, 0.03); }

/* ----- Classic: a gray tray with the title and range on it, the funnel and its catches on a white card inside; pill bands, bolder type ----- */
.ui-gdf { --ui-gdf-tray: var(--aui-subtle, #f0f0f2); padding: 4px; border-radius: calc(var(--aui-radius-lg, 16px) + 4px); background: var(--ui-gdf-tray); box-shadow: none; font-family: var(--aui-font, "Inter", ui-sans-serif, system-ui, -apple-system, "Segoe UI", Roboto, sans-serif); font-size: 13px; letter-spacing: -0.006em; }
.ui-gdf__bar { margin: 0; padding: 7px 8px 9px 12px; }
.ui-gdf__title { font-weight: 600; }
.ui-gdf__agent { height: 22px; padding: 0 9px 0 4px; border-radius: 999px; background: var(--ui-gdf-card); box-shadow: var(--ui-gdf-shadow); font-weight: 600; line-height: 22px; }
.ui-gdf__live { font-weight: 600; }
.ui-gdf__ranges { padding: 2px; border-radius: 999px; background: rgba(0, 0, 0, 0.05); }
.ui-gdf__range { height: 22px; padding: 0 9px; border-radius: 999px; font-weight: 600; }
.ui-gdf__range[aria-checked="true"] { background: var(--ui-gdf-card); box-shadow: var(--ui-gdf-shadow); }
.ui-gdf__stages, .ui-gdf__panel, .ui-gdf__empty { background: var(--ui-gdf-card); }
.ui-gdf__stages { margin: 0; padding: 8px 8px 0; border-radius: var(--aui-radius-lg, 16px) var(--aui-radius-lg, 16px) 0 0; }
.ui-gdf__empty { border-radius: var(--aui-radius-lg, 16px); }
.ui-gdf__row { border-radius: 10px; }
.ui-gdf__label { font-size: 12.5px; font-weight: 500; }
.ui-gdf__count { font-size: 12.5px; font-weight: 600; }
.ui-gdf__meta, .ui-gdf__pct { font-size: 11.5px; }
.ui-gdf__core, .ui-gdf__end, .ui-gdf__clip { rx: 9px; }
.ui-gdf__g-core-a { stop-color: color-mix(in srgb, var(--ui-gdf-flow) 26%, var(--ui-gdf-card)); }
.ui-gdf__g-core-b { stop-color: color-mix(in srgb, var(--ui-gdf-flow) 14%, var(--ui-gdf-card)); }
.ui-gdf__end { fill: color-mix(in srgb, var(--ui-gdf-c) 30%, var(--ui-gdf-card)); }
.ui-gdf__panel { margin: 0; padding: 14px 12px 12px; border-top: 1px solid var(--ui-gdf-line); border-radius: 0 0 var(--aui-radius-lg, 16px) var(--aui-radius-lg, 16px); }
.ui-gdf__panel-title { font-weight: 600; }
.ui-gdf__ex { border-radius: 12px; background: var(--ui-gdf-tray); box-shadow: none; }
.ui-gdf__logo { border-radius: 999px; }
.ui-gdf__part { border-radius: 12px; background: var(--ui-gdf-tray); box-shadow: none; }
.ui-gdf__part-value { font-weight: 600; }
.ui-gdf__part-track { height: 6px; border-radius: 999px; background: var(--ui-gdf-card); box-shadow: none; }
.ui-gdf__part-fill { background: var(--ui-gdf-c); box-shadow: none; }
.ui-gdf__act { height: 26px; padding: 0 11px; border-radius: 999px; background: var(--ui-gdf-strong); box-shadow: none; font-weight: 600; color: var(--ui-gdf-card); }
.ui-gdf__act:hover { background: var(--ui-gdf-ink); }
.ui-gdf__none { border-radius: 12px; background: var(--ui-gdf-tray); box-shadow: none; }
.ui-gdf__hit { font-weight: 500; }
:where(.dark, [data-theme="dark"]) .ui-gdf { --ui-gdf-tray: var(--aui-subtle, #141416); }
:where(.dark, [data-theme="dark"]) .ui-gdf__ranges { background: rgba(255, 255, 255, 0.06); }
:where(.dark, [data-theme="dark"]) .ui-gdf__ex, :where(.dark, [data-theme="dark"]) .ui-gdf__part { background: var(--ui-gdf-tray); }
:where(.dark, [data-theme="dark"]) .ui-gdf .ui-gdf__act:hover { background: var(--ui-gdf-ink); }
`;
