"use client";

/*
 * affectUI Pro – licensed under https://www.affectui.com/license, not under this project's open-source license. Don't copy it out of this project.
 */
import { useEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { AgentTree, type TreeAgent } from "@/components/ui/agent-tree";

/*
 * Run Inspector – everything about one agent run on one page, built on Agent Tree.
 *   · the run's numbers sit under its title: duration, cost, tokens, model and tool calls, errors
 *   · Agent Tree shows who started whom; every card carries a small trace of its own calls, on its own clock
 *   · a click on a call opens it right under its row – what went wrong or came back, and what it was called with
 *   · a click on a card picks the agent: the others fade, the numbers sum up its part of the run
 * One `run` tree feeds all of it; Agent Tree installs with it.
 * The styles are injected below, so no extra files are needed.
 */

export type RunSpanKind = "agent" | "llm" | "tool";
export type RunSpanStatus = "queued" | "running" | "waiting" | "done" | "failed";

export type RunSpan = {
  id: string;
  name: string;
  /** The orchestrator and its sub-agents are "agent"; their model calls "llm", everything they call "tool" */
  kind: RunSpanKind;
  status: RunSpanStatus;
  /** When it started and ended, in ms from the start of the run – leave the end out while it runs */
  start: number;
  end?: number;
  model?: string;
  /** A few muted words after the name – the model, the query, the target */
  detail?: string;
  /** A small mark, e.g. the model maker's or the tool's logo */
  icon?: ReactNode;
  /** An agent: what it was asked to do */
  task?: string;
  /** A waiting agent: what it asks you */
  ask?: string;
  /** A tool call: the function's name, e.g. "web_search" – defaults to the name */
  tool?: string;
  /** A tool call: what it was called with and what it returned – objects are pretty-printed */
  args?: unknown;
  result?: unknown;
  tokensIn?: number;
  tokensOut?: number;
  /** Its own cost – an agent's children are added on top */
  cost?: number;
  /** A short preview of what went in and came out */
  input?: string;
  output?: string;
  error?: string;
  children?: RunSpan[];
};

export type RunInspectorProps = {
  run: RunSpan;
  /** An agent that watches the run rather than working in it – shown beside the orchestrator */
  supervisor?: RunSpan;
  now?: number;
  startedAt?: number;
  selected?: string | null;
  onSelectedChange?: (id: string | null) => void;
  /** Controlled id of the call opened under its row */
  call?: string | null;
  onCallChange?: (id: string | null) => void;
  formatCost?: (amount: number) => string;
  className?: string;
};

const walk = (s: RunSpan): RunSpan[] => [s, ...(s.children ?? []).flatMap(walk)];
const ownCalls = (s: RunSpan) => (s.children ?? []).filter((c) => c.kind !== "agent").sort((a, b) => a.start - b.start);
const money = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD", minimumFractionDigits: 2, maximumFractionDigits: 2 });
const dollars = (n: number) => (n === 0 ? "$0" : n < 0.01 ? `$${n.toFixed(3)}` : money.format(n));
const took = (ms: number) => {
  if (ms < 10_000) return `${(ms / 1000).toFixed(1)}s`;
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s}s`;
  // Seconds only while they still matter – past ten minutes it's "48m", past an hour "2h 15m"
  if (s < 600) return `${Math.floor(s / 60)}m ${String(s % 60).padStart(2, "0")}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m`;
  return `${Math.floor(s / 3600)}h ${String(Math.floor(s / 60) % 60).padStart(2, "0")}m`;
};
const count = (n: number) => (n >= 1_000_000 ? `${(n / 1_000_000).toFixed(n >= 10_000_000 ? 0 : 1)}M` : n >= 1000 ? `${(n / 1000).toFixed(n >= 10_000 ? 0 : 1)}k` : String(n));
/** A value in one line: text as it is, anything else as compact JSON */
const gist = (v: unknown) =>
  v === undefined || v === null || v === ""
    ? undefined
    : typeof v === "string"
      ? v
      : JSON.stringify(v)
          .replace(/"([^"]+)":/g, "$1: ")
          .replace(/,/g, ", ");
/** Rows a card shows before "+N more" */
const ROWS = 5;

export function RunInspector({ run, supervisor, now: nowProp, startedAt, selected, onSelectedChange, call, onCallChange, formatCost = dollars, className }: RunInspectorProps) {
  const base = useRef(startedAt ?? Date.now() - (nowProp ?? 0));
  if (startedAt !== undefined) base.current = startedAt;
  const all = useMemo(() => [...walk(run), ...(supervisor ? walk(supervisor) : [])], [run, supervisor]);
  const live = all.some((s) => s.status === "running" || s.status === "waiting");
  const [tick, setTick] = useState(() => Date.now());
  useEffect(() => {
    if (nowProp !== undefined || !live) return;
    const id = window.setInterval(() => setTick(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [nowProp, live]);
  const now = nowProp ?? tick - base.current;
  // Running spans reach up to now; one that hasn't started yet takes no time
  const endOf = (s: RunSpan) => s.end ?? (s.status === "queued" ? s.start : Math.max(now, s.start));

  const [innerSelected, setInnerSelected] = useState<string | null>(null);
  const pickedId = selected !== undefined ? selected : innerSelected;
  const picked = (pickedId && all.find((s) => s.id === pickedId && s.kind === "agent")) || run;
  const pick = (id: string | null) => {
    const next = id === run.id || id === pickedId ? null : id;
    setInnerSelected(next);
    onSelectedChange?.(next);
  };
  const [innerCall, setInnerCall] = useState<string | null>(null);
  const callId = call !== undefined ? call : innerCall;
  const pickCall = (id: string | null) => {
    setInnerCall(id);
    onCallChange?.(id);
  };
  const [more, setMore] = useState<string[]>([]);

  /** The small trace on a card: one row per own call, bars on the agent's own clock */
  const trace = (a: RunSpan) => {
    const calls = ownCalls(a);
    if (!calls.length) return undefined;
    const from = a.start;
    const span = Math.max(1, endOf(a) - from);
    const open = more.includes(a.id);
    const rows = open || calls.length <= ROWS ? calls : calls.slice(0, ROWS - 1);
    return (
      <div className="ui-rin__trace" role="list" aria-label={`Calls of ${a.name}`}>
        {rows.map((c) => {
          const left = ((c.start - from) / span) * 100;
          const width = Math.max(2.5, ((endOf(c) - c.start) / span) * 100);
          const shown = callId === c.id;
          return (
            <div key={c.id} role="listitem" className="ui-rin__item">
              <button
                type="button"
                className="ui-rin__row"
                data-kind={c.kind}
                data-status={c.status}
                aria-expanded={shown}
                aria-controls={shown ? `${c.id}-detail` : undefined}
                aria-label={`${c.name}, ${c.status === "running" ? "running" : took(endOf(c) - c.start)}${c.status === "failed" ? ", failed" : ""}`}
                onClick={(e) => {
                  e.stopPropagation();
                  pickCall(callId === c.id ? null : c.id);
                }}
                onKeyDown={(e) => {
                  e.stopPropagation();
                  if (e.key === "Escape" && shown) pickCall(null);
                }}
              >
                <span className="ui-rin__icon">{c.icon}</span>
                <span className="ui-rin__name" dir="auto" title={c.name}>
                  {c.name}
                </span>
                <span className="ui-rin__track" aria-hidden="true">
                  <span className="ui-rin__bar" style={{ left: `${Math.min(left, 100 - width)}%`, width: `${width}%` } as CSSProperties} />
                </span>
                <span className="ui-rin__took">{c.status === "running" ? "…" : took(endOf(c) - c.start)}</span>
              </button>
              {/* The picked call opens right under its row: what it is, what went wrong or came back, and what it was called with */}
              {shown && (
                <div id={`${c.id}-detail`} className="ui-rin__detail" data-status={c.status}>
                  <p className="ui-rin__detail-what">
                    <span>{c.kind === "tool" ? (c.tool ?? c.detail ?? "Tool") : (c.model ?? "Model")}</span>
                    <span data-state="">{c.status === "failed" ? "Failed" : c.status === "running" ? "Running…" : c.status === "done" ? "Done" : "Queued"}</span>
                  </p>
                  {c.error ? (
                    <p className="ui-rin__detail-error" dir="auto">
                      {c.error}
                    </p>
                  ) : (
                    <p className="ui-rin__detail-out" dir="auto">
                      {gist(c.result ?? c.output) ?? (c.status === "running" ? "Still running…" : "No output")}
                    </p>
                  )}
                  {gist(c.args ?? c.input) && (
                    <p className="ui-rin__detail-in" dir="auto">
                      <span>{c.kind === "tool" ? "Called with" : "Prompt"}</span> {gist(c.args ?? c.input)}
                    </p>
                  )}
                </div>
              )}
            </div>
          );
        })}
        {calls.length > ROWS && (
          <button
            type="button"
            className="ui-rin__more"
            onClick={(e) => {
              e.stopPropagation();
              setMore((m) => (open ? m.filter((x) => x !== a.id) : [...m, a.id]));
            }}
            onKeyDown={(e) => e.stopPropagation()}
          >
            {open ? "Show less" : `+${calls.length - ROWS + 1} more`}
          </button>
        )}
      </div>
    );
  };

  const toTree = (s: RunSpan): TreeAgent => {
    const own = ownCalls(s);
    return {
      id: s.id,
      name: s.name,
      task: s.task ?? s.input ?? "",
      model: s.model,
      avatar: s.icon,
      status: s.status,
      cost: (s.cost ?? 0) + own.reduce((sum, c) => sum + (c.cost ?? 0), 0) || undefined,
      ask: s.ask,
      error: s.error,
      started: base.current + s.start,
      ended: s.end !== undefined ? base.current + s.end : undefined,
      extra: trace(s),
      children: (s.children ?? []).filter((c) => c.kind === "agent").map(toTree),
    };
  };

  // The panel's numbers: the picked agent's part of the run, or the whole run
  const part = walk(picked);
  const calls = part.filter((s) => s.kind !== "agent");
  const facts: [string, string, boolean?][] = [
    ["Duration", took(endOf(picked) - picked.start)],
    ["Cost", formatCost(part.reduce((sum, s) => sum + (s.cost ?? 0), 0))],
    ["Tokens", count(part.reduce((sum, s) => sum + (s.tokensIn ?? 0) + (s.tokensOut ?? 0), 0))],
    ["Model calls", String(calls.filter((c) => c.kind === "llm").length)],
    ["Tool calls", String(calls.filter((c) => c.kind === "tool").length)],
    ["Errors", String(part.filter((s) => s.status === "failed").length), part.some((s) => s.status === "failed")],
  ];

  return (
    <section className={["ui-rin", className].filter(Boolean).join(" ")} aria-label={`Run: ${run.task ?? run.name}`}>
      <style href="ui-run-inspector" precedence="default">
        {css}
      </style>
      <AgentTree
        root={toTree(run)}
        beside={supervisor ? toTree(supervisor) : undefined}
        now={base.current + now}
        selected={picked.id === run.id ? null : picked.id}
        onSelect={(a) => pick(a.id)}
        formatCost={formatCost}
        title={run.task ?? "Agents"}
        top={
          /* The numbers of the picked part, right under the title – the cards below never move for it */
          <section className="ui-rin__card" aria-label={picked.id === run.id ? "Whole run" : picked.name}>
            <div className="ui-rin__card-head">
              <dl className="ui-rin__facts">
                {facts.map(([k, v, bad]) => (
                  <div key={k}>
                    <dt>{k}</dt>
                    <dd data-bad={bad ? "" : undefined}>{v}</dd>
                  </div>
                ))}
              </dl>
            </div>
          </section>
        }
      />
    </section>
  );
}

const css = /* css */ `
.ui-rin {
  --ui-rin-tray: var(--aui-subtle, #f0f0f0);
  --ui-rin-card: var(--aui-surface, #ffffff);
  --ui-rin-ink: var(--aui-ink, #171717);
  --ui-rin-text: var(--aui-muted, #6b6b6b);
  --ui-rin-muted: var(--aui-muted, #8a8a8a);
  --ui-rin-faint: var(--aui-placeholder, #b8b8b8);
  --ui-rin-line: var(--aui-border, #ececec);
  --ui-rin-track: #f3f3f3;
  --ui-rin-fill: var(--aui-subtle, #f5f5f5);
  --ui-rin-picked: #eaf6ff;
  --ui-rin-llm-bg: #f1e9fb;
  --ui-rin-llm-edge: #d0b7ee;
  --ui-rin-tool-bg: #e2f1f6;
  --ui-rin-tool-edge: #a9d2e2;
  --ui-rin-error-bg: #fdecea;
  --ui-rin-error-edge: #ff8a7a;
  --ui-rin-error-fg: var(--aui-danger, #c4320a);
  --ui-rin-focus: var(--aui-focus, rgba(0, 96, 226, 0.7));
  --ui-rin-ease: var(--aui-ease, cubic-bezier(0.22, 1, 0.36, 1));
  --ui-rin-details-w: 680px;
  box-sizing: border-box;
  width: 100%;
  min-width: 0;
  container-type: inline-size;
  font-family: var(--aui-font, "Inter", ui-sans-serif, system-ui, -apple-system, "Segoe UI", Roboto, sans-serif);
  font-size: 14px;
  line-height: 20px;
  letter-spacing: -0.006em;
  color: var(--ui-rin-ink);
  -webkit-font-smoothing: antialiased;
}
.ui-rin *, .ui-rin *::before, .ui-rin *::after { box-sizing: border-box; }
:where(.ui-rin) button { margin: 0; padding: 0; border: 0; background: none; font: inherit; color: inherit; text-align: inherit; cursor: pointer; -webkit-tap-highlight-color: transparent; }
.ui-rin :is(.ui-rin__row, .ui-rin__more):focus-visible { outline: 2px solid var(--ui-rin-focus); outline-offset: -2px; }
.ui-rin p, .ui-rin dl, .ui-rin dd { margin: 0; }
.ui-rin svg { display: block; flex: none; }
/* Wider cards, so a trace fits on them */
.ui-rin .ui-agt { --ui-agt-card-w: 300px; }
/* The run's title and totals span as wide as the numbers under them */
.ui-rin .ui-agt__bar { width: min(100%, var(--ui-rin-details-w)); margin-inline: auto; }

/* ----- The trace on a card ----- */
/* Classic: the trace is a second white card in the card's tray */
.ui-rin__trace { display: grid; gap: 1px; padding: 4px; border-radius: calc(var(--aui-radius-lg, 16px) - 4px); background: var(--ui-rin-card); box-shadow: var(--aui-shadow-card, 0 0 0 1px var(--ui-rin-line), 0 1px 2px rgba(0, 0, 0, 0.04)); }
.ui-rin__row { display: grid; grid-template-columns: 16px minmax(0, 1fr) 56px 50px; align-items: center; gap: 6px; height: 26px; padding: 0 6px; border-radius: calc(var(--aui-radius-sm, 7px) + 1px); font-size: 12.5px; line-height: 16px; color: var(--ui-rin-text); transition: background-color 140ms ease, color 140ms ease; }
.ui-rin__row:hover { background: var(--ui-rin-fill); color: var(--ui-rin-ink); }
.ui-rin__row[aria-expanded="true"] { background: var(--ui-rin-picked); color: var(--ui-rin-ink); }
.ui-rin__icon { display: grid; width: 16px; height: 16px; place-items: center; }
.ui-rin__icon > svg { width: 12px; height: 12px; }
.ui-rin__name { overflow: hidden; white-space: nowrap; text-overflow: ellipsis; }
.ui-rin__track { position: relative; height: 8px; border-radius: 3px; background: var(--ui-rin-track); overflow: hidden; }
/* A bar per call: a light tint and a hairline in its kind's color, red when it failed */
.ui-rin__bar { position: absolute; top: 0; bottom: 0; border-radius: 3px; background: var(--ui-rin-tool-bg); box-shadow: inset 0 0 0 0.5px var(--ui-rin-tool-edge); transition: left 400ms var(--ui-rin-ease), width 400ms var(--ui-rin-ease); }
.ui-rin__row[data-kind="llm"] .ui-rin__bar { background: var(--ui-rin-llm-bg); box-shadow: inset 0 0 0 0.5px var(--ui-rin-llm-edge); }
.ui-rin__row[data-status="failed"] .ui-rin__bar { background: var(--ui-rin-error-bg); box-shadow: inset 0 0 0 0.5px var(--ui-rin-error-edge); }
.ui-rin__row[data-status="failed"] .ui-rin__took { color: var(--ui-rin-error-fg); }
/* While it runs, a sheen sweeps across the bar and its leading edge glows */
.ui-rin__row[data-status="running"] .ui-rin__bar { background-image: linear-gradient(90deg, transparent, rgba(255, 255, 255, 0.8), transparent); background-size: 40px 100%; background-repeat: no-repeat; animation: ui-rin-sweep 1.3s linear infinite; }
.ui-rin__row[data-status="running"] .ui-rin__bar::after { content: ""; position: absolute; top: 0; right: 0; bottom: 0; width: 6px; border-radius: 3px; background: linear-gradient(90deg, transparent, var(--ui-rin-tool-edge)); }
.ui-rin__row[data-kind="llm"][data-status="running"] .ui-rin__bar::after { background: linear-gradient(90deg, transparent, var(--ui-rin-llm-edge)); }
.ui-rin__took { font-variant-numeric: tabular-nums; color: var(--ui-rin-muted); text-align: right; white-space: nowrap; }
.ui-rin__more { justify-self: start; height: 24px; margin-left: 2px; padding: 0 4px; border-radius: calc(var(--aui-radius-sm, 7px) - 1px); font-size: 12px; color: var(--ui-rin-muted); }
.ui-rin__more:hover { color: var(--ui-rin-ink); }

/* ----- The numbers under the title ----- */
/* One fixed width – it doesn't follow the agents as they come and go – with a clear hairline all around */
.ui-rin__card { display: grid; width: min(100%, var(--ui-rin-details-w)); margin-inline: auto; min-width: 0; padding: 4px; border-radius: var(--aui-radius-lg, 16px); background: var(--ui-rin-tray); }
.ui-rin__card-head { padding: 12px 18px; border-radius: calc(var(--aui-radius-lg, 16px) - 4px); background: var(--ui-rin-card); box-shadow: var(--aui-shadow-card, 0 0 0 1px var(--ui-rin-line), 0 1px 2px rgba(0, 0, 0, 0.04)); }
.ui-rin__facts { display: grid; grid-template-columns: repeat(6, minmax(0, 1fr)); gap: 12px 28px; }
.ui-rin__facts dt { font-size: 12px; line-height: 16px; color: var(--ui-rin-muted); }
.ui-rin__facts dd { font-size: 14px; font-weight: 500; line-height: 20px; color: var(--ui-rin-ink); font-variant-numeric: tabular-nums; }
.ui-rin__facts dd[data-bad] { color: var(--ui-rin-error-fg); }
/* A picked call opens right under its row, in a quiet inset */
.ui-rin__item { display: grid; min-width: 0; }
.ui-rin__detail { display: grid; gap: 2px; margin: 2px 0 6px; padding: 8px 10px 9px; border-radius: calc(var(--aui-radius-lg, 16px) - 6px); background: var(--ui-rin-fill); font-size: 12.5px; line-height: 18px; animation: ui-rin-open 260ms var(--ui-rin-ease) both; }
.ui-rin__detail-what { display: flex; align-items: baseline; gap: 8px; min-width: 0; }
.ui-rin__detail-what > span:first-child { min-width: 0; overflow: hidden; font-family: var(--aui-font-mono, ui-monospace, "SF Mono", Menlo, monospace); font-size: 11px; color: var(--ui-rin-muted); white-space: nowrap; text-overflow: ellipsis; }
.ui-rin__detail-what > [data-state] { flex: none; margin-left: auto; font-size: 11px; color: var(--ui-rin-muted); }
.ui-rin__detail[data-status="failed"] [data-state] { font-weight: 500; color: var(--ui-rin-error-fg); }
.ui-rin__detail-error { color: var(--ui-rin-error-fg); overflow-wrap: anywhere; }
.ui-rin__detail-out { color: var(--ui-rin-ink); display: -webkit-box; overflow: hidden; -webkit-line-clamp: 3; -webkit-box-orient: vertical; overflow-wrap: anywhere; }
.ui-rin__detail-in { overflow: hidden; font-family: var(--aui-font-mono, ui-monospace, "SF Mono", Menlo, monospace); font-size: 11px; color: var(--ui-rin-muted); white-space: nowrap; text-overflow: ellipsis; }
.ui-rin__detail-in > span { font-family: var(--aui-font, "Inter", system-ui, sans-serif); color: var(--ui-rin-faint); }
@container (max-width: 720px) {
  .ui-rin__facts { grid-template-columns: repeat(3, minmax(0, 1fr)); }
}
@keyframes ui-rin-sweep { from { background-position: -40px 0; } to { background-position: calc(100% + 40px) 0; } }
@keyframes ui-rin-open { from { opacity: 0; transform: translateY(-3px); } to { opacity: 1; transform: none; } }
@media (prefers-reduced-motion: reduce) {
  .ui-rin *, .ui-rin *::before, .ui-rin *::after { animation: none !important; transition: none !important; }
}
:where(.dark, [data-theme="dark"]) .ui-rin {
  --ui-rin-tray: var(--aui-subtle, #19191c);
  --ui-rin-card: var(--aui-surface, #232326);
  --ui-rin-ink: var(--aui-ink, #ededed);
  --ui-rin-text: var(--aui-muted, #a1a1a6);
  --ui-rin-muted: var(--aui-muted, #7c7c82);
  --ui-rin-faint: var(--aui-placeholder, #4a4a50);
  --ui-rin-line: var(--aui-border, #2a2a2e);
  --ui-rin-track: #2a2a2e;
  --ui-rin-fill: var(--aui-subtle, #26262a);
  --ui-rin-picked: #162b3f;
  --ui-rin-llm-bg: #39244c;
  --ui-rin-llm-edge: #6f4793;
  --ui-rin-tool-bg: #15303b;
  --ui-rin-tool-edge: #0a85b8;
  --ui-rin-error-bg: #3b1c14;
  --ui-rin-error-edge: #7a3725;
  --ui-rin-error-fg: var(--aui-danger, #ff8a7a);
  --ui-rin-focus: var(--aui-focus, rgba(77, 141, 255, 0.8));
}
`;
