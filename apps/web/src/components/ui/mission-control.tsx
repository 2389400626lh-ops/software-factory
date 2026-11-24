"use client";

/*
 * affectUI Pro – licensed under https://www.affectui.com/license, not under this project's open-source license. Don't copy it out of this project.
 */
import { type KeyboardEvent, type ReactNode, useLayoutEffect, useRef, useState } from "react";
import { AgentRecap, type RecapEvent } from "@/components/ui/agent-recap";
import { AgentFleet, type FleetAgent } from "@/components/ui/agent-fleet";
import { AgentInbox, type AgentTask } from "@/components/ui/agent-inbox";

/*
 * Mission Control – all agents at a glance, built from affectUI components.
 *   · Agent Recap as a summary strip on top: what happened since you looked, as counts and an activity curve
 *   · Agent Fleet in the middle: who runs under whom
 *   · Agent Inbox on the side, as the list of what needs you
 *   · one filter – running, needs you, failed – picks agents, and all three parts show only them
 *   · a dot on the chart points at its agent: it stays in the fleet and the inbox, the rest fades
 * One `agents` list feeds all of it; the three components install with it.
 * The styles are injected below, so no extra files are needed.
 */

export type MissionStatus = "queued" | "running" | "waiting" | "done" | "failed";

export type MissionAgent = {
  id: string;
  name: string;
  model?: string;
  /** A small mark, e.g. the model maker's logo */
  avatar?: ReactNode;
  status: MissionStatus;
  /** What it works on now */
  task: string;
  /** A waiting agent: what it asks you */
  ask?: string;
  /** A failed agent: what went wrong */
  error?: string;
  cost?: number;
  /** Epoch ms */
  started?: number;
  ended?: number;
  tools?: ReactNode[];
  /** Agents it started */
  children?: MissionAgent[];
};

/** Something an agent did while you were away – `agent` is the id it belongs to */
export type MissionEvent = RecapEvent & { agent: string };

export type MissionFilter = "all" | "running" | "waiting" | "failed";

export type MissionControlProps = {
  agents: MissionAgent[];
  events?: MissionEvent[];
  /** When you last looked – the strip on top starts here */
  since: number;
  now?: number;
  /** Controlled filter */
  filter?: MissionFilter;
  defaultFilter?: MissionFilter;
  onFilterChange?: (filter: MissionFilter) => void;
  onApprove?: (agent: MissionAgent) => void;
  onReject?: (agent: MissionAgent) => void;
  onRetry?: (agent: MissionAgent) => void;
  /** Dismiss for a failed agent, from its card in the middle – it then counts as done */
  onDismiss?: (agent: MissionAgent) => void;
  title?: string;
  className?: string;
};

const FILTERS: { id: MissionFilter; label: string }[] = [
  { id: "all", label: "All" },
  { id: "running", label: "Running" },
  { id: "waiting", label: "Needs you" },
  { id: "failed", label: "Failed" },
];

/** "Needs you" is everything waiting on you: an agent that asks, and one that failed and waits for a retry */
const matches = (a: MissionAgent, filter: MissionFilter) => filter === "all" || a.status === filter || (filter === "waiting" && a.status === "failed");
const walk = (a: MissionAgent): MissionAgent[] => [a, ...(a.children ?? []).flatMap(walk)];
/** An agent shows when it matches – or when one of its sub-agents does, so the way to it stays */
const keep = (a: MissionAgent, filter: MissionFilter): MissionAgent | null => {
  const kids = (a.children ?? []).map((k) => keep(k, filter)).filter((k): k is MissionAgent => !!k);
  return matches(a, filter) || kids.length ? { ...a, children: kids } : null;
};

/** An answer from any part – the inbox, the middle – changes the agent everywhere at once */
type Answer = "approve" | "reject" | "retry" | "dismiss";
const AFTER: Record<Answer, MissionStatus> = { approve: "running", reject: "failed", retry: "running", dismiss: "done" };

export function MissionControl({
  agents: given,
  events: givenEvents = [],
  since,
  now,
  filter,
  defaultFilter = "all",
  onFilterChange,
  onApprove,
  onReject,
  onRetry,
  onDismiss,
  title = "Mission control",
  className,
}: MissionControlProps) {
  const [innerFilter, setInnerFilter] = useState(defaultFilter);
  const picked = filter ?? innerFilter;
  const pick = (f: MissionFilter) => {
    setInnerFilter(f);
    onFilterChange?.(f);
  };

  // The row keeps the height of its tallest look – a filter with fewer agents leaves the inbox as tall, just emptier
  const main = useRef<HTMLDivElement>(null);
  const [tallest, setTallest] = useState(0);
  useLayoutEffect(() => {
    const el = main.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(() => setTallest((h) => Math.max(h, el.offsetHeight)));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  // A dot on the chart points at its agent: it stays in the middle and in the inbox, the rest fades
  const [pointed, setPointed] = useState<string | null>(null);

  // Answers made here hold until the agent's status changes in your data – so an answer shows at once, and your
  // update (or none, without handlers) takes over from there
  const [answers, setAnswers] = useState<Record<string, { from: MissionStatus; to: MissionStatus }>>({});
  const apply = (a: MissionAgent): MissionAgent => {
    const done = answers[a.id];
    const status = done && done.from === a.status ? done.to : a.status;
    const changed = status !== a.status;
    return {
      ...a,
      status,
      ask: status === "waiting" ? a.ask : undefined,
      error: status === "failed" ? (changed ? "You rejected the request" : a.error) : undefined,
      children: a.children?.map(apply),
    };
  };
  const agents = given.map(apply);
  const rawById = new Map(given.flatMap(walk).map((a) => [a.id, a]));
  const answer = (id: string, action: Answer) => {
    const a = rawById.get(id);
    if (!a) return;
    setAnswers((all) => ({ ...all, [id]: { from: a.status, to: AFTER[action] } }));
    ({ approve: onApprove, reject: onReject, retry: onRetry, dismiss: onDismiss })[action]?.(a);
  };
  // What was answered drops out of "needs you" on the curve too
  const settledIds = new Set(Object.keys(answers).filter((id) => agents.flatMap(walk).some((a) => a.id === id && a.status !== "waiting" && a.status !== "failed")));
  const events = givenEvents.map((e) => (settledIds.has(e.agent) && (e.kind === "needs" || e.kind === "failed") ? { ...e, kind: "done" as const } : e));

  const everyone = agents.flatMap(walk);
  const count = (f: MissionFilter) => everyone.filter((a) => matches(a, f)).length;
  // The filter is one tab stop: the arrows pick the next one that has agents, Home and End the ends
  const filterRef = useRef<HTMLDivElement>(null);
  const onFilterKey = (e: KeyboardEvent<HTMLDivElement>) => {
    const open = FILTERS.filter((f) => f.id === "all" || count(f.id) > 0);
    const at = open.findIndex((f) => f.id === picked);
    const to = e.key === "ArrowRight" || e.key === "ArrowDown" ? at + 1 : e.key === "ArrowLeft" || e.key === "ArrowUp" ? at - 1 : e.key === "Home" ? 0 : e.key === "End" ? open.length - 1 : null;
    if (to === null) return;
    e.preventDefault();
    const next = open[(to + open.length) % open.length];
    pick(next.id);
    filterRef.current?.querySelector<HTMLButtonElement>(`[data-kind="${next.id}"]`)?.focus();
  };

  const shown = agents.map((a) => keep(a, picked)).filter((a): a is MissionAgent => !!a);
  const ids = new Set(shown.flatMap(walk).filter((a) => matches(a, picked)).map((a) => a.id));
  const byId = new Map(everyone.map((a) => [a.id, a]));

  // The middle
  const toFleet = (a: MissionAgent): FleetAgent => ({
    id: a.id,
    name: a.name,
    task: a.task,
    model: a.model,
    avatar: a.avatar,
    tools: a.tools,
    status: a.status,
    ask: a.ask,
    error: a.error,
    cost: a.cost,
    started: a.started,
    ended: a.ended,
    children: a.children?.map(toFleet),
  });

  // The side: what needs you – an agent waiting for an answer or one that failed
  const needs: AgentTask[] = everyone
    .filter((a) => ids.has(a.id) && (a.status === "waiting" || a.status === "failed"))
    .map((a) => ({ id: a.id, title: a.task, description: a.ask ?? a.error, agent: a.status === "waiting" ? `Asked by ${a.name}` : `Stopped in ${a.name}`, status: a.status === "waiting" ? "waiting" : "failed", startedAt: a.started }));
  const agentOf = (t: AgentTask) => byId.get(t.id)!;

  return (
    <section className={["ui-mc", className].filter(Boolean).join(" ")} aria-label={title}>
      <style href="ui-mission-control" precedence="default">
        {css}
      </style>
      <header className="ui-mc__bar">
        <h2 className="ui-mc__title">{title}</h2>
        {/* One filter for all three parts */}
        <div ref={filterRef} className="ui-mc__filter" role="radiogroup" aria-label="Show agents" onKeyDown={onFilterKey}>
          {FILTERS.map((f) => {
            const n = count(f.id);
            return (
              <button
                key={f.id}
                type="button"
                role="radio"
                aria-checked={picked === f.id}
                tabIndex={picked === f.id ? 0 : -1}
                className="ui-mc__chip"
                data-kind={f.id}
                disabled={n === 0 && f.id !== "all"}
                onClick={() => pick(f.id)}
              >
                {f.label}
                <span className="ui-mc__n">{n}</span>
              </button>
            );
          })}
        </div>
      </header>

      <AgentRecap events={events.filter((e) => ids.has(e.agent))} since={since} until={now} board={false} title="Since you looked" replay={0} onHover={(e) => setPointed(e ? (e as MissionEvent).agent : null)} />

      <div className="ui-mc__grid" style={tallest ? { minHeight: tallest } : undefined}>
        <div ref={main} className="ui-mc__main">
          <div className="ui-mc__panel">
            <AgentFleet key={picked} agents={shown.map(toFleet)} now={now} title="Agents" highlight={pointed} onResolve={(a, action) => answer(a.id, action)} />
          </div>
        </div>
        <aside className="ui-mc__side">
          <AgentInbox
            tasks={needs}
            view="list"
            lanes={["needs"]}
            highlight={pointed && needs.some((t) => t.id === pointed) ? pointed : null}
            title="Inbox"
            onApprove={(t) => answer(agentOf(t).id, "approve")}
            onReject={(t) => answer(agentOf(t).id, "reject")}
            onRetry={(t) => answer(agentOf(t).id, "retry")}
          />
        </aside>
      </div>
    </section>
  );
}

const css = /* css */ `
.ui-mc {
  --ui-mc-ink: var(--aui-ink, #171717);
  --ui-mc-text: var(--aui-muted, #6b6b6b);
  --ui-mc-muted: var(--aui-muted, #8a8a8a);
  --ui-mc-track: var(--aui-subtle, #f0f0f0);
  --ui-mc-card: #ffffff;
  --ui-mc-panel: var(--aui-surface, #ffffff);
  --ui-mc-line: var(--aui-border, #ececec);
  --ui-mc-shadow: 0 0 0 1px #e6e6e6, 0 1px 2px rgba(0, 0, 0, 0.05);
  --ui-mc-stroke: var(--aui-shadow-card, 0 0 0 1px #ececec, 0 1px 2px rgba(0, 0, 0, 0.04));
  --ui-mc-focus: var(--aui-focus, rgba(0, 96, 226, 0.7));
  /* One gap between all parts – down and across */
  --ui-mc-gap: 16px;
  /* The fleet's own width and the white card's padding around it */
  --ui-mc-fleet-w: 664px;
  box-sizing: border-box;
  display: grid;
  gap: var(--ui-mc-gap);
  width: 100%;
  min-width: 0;
  /* Named, so the queries below ask the block's width – not that of a component inside it */
  container: ui-mc / inline-size;
  font-family: var(--aui-font, "Inter", ui-sans-serif, system-ui, -apple-system, "Segoe UI", Roboto, sans-serif);
  font-size: 14px;
  letter-spacing: -0.006em;
  line-height: 20px;
  color: var(--ui-mc-ink);
  -webkit-font-smoothing: antialiased;
}
.ui-mc *, .ui-mc *::before, .ui-mc *::after { box-sizing: border-box; }
.ui-mc__bar { display: flex; flex-wrap: wrap; align-items: center; gap: 8px 16px; min-width: 0; }
.ui-mc__title { flex: 1 1 0; min-width: min(160px, 100%); margin: 0; overflow: hidden; font-size: 15px; font-weight: 500; line-height: 22px; white-space: nowrap; text-overflow: ellipsis; }
/* The filter: a segmented control – the picked one lifts as a white pill */
.ui-mc__filter { display: flex; gap: 2px; max-width: 100%; overflow-x: auto; scrollbar-width: none; padding: 3px; border-radius: 999px; background: var(--ui-mc-track); }
.ui-mc__filter::-webkit-scrollbar { display: none; }
.ui-mc__chip { flex: none; display: inline-flex; align-items: center; gap: 6px; height: 28px; margin: 0; padding: 0 12px; border: 0; border-radius: 999px; background: none; font: inherit; font-size: 12.5px; font-weight: 500; color: var(--ui-mc-text); white-space: nowrap; cursor: pointer; transition: background-color 160ms ease, color 160ms ease, box-shadow 160ms ease; -webkit-tap-highlight-color: transparent; }
.ui-mc__chip:hover:not(:disabled) { color: var(--ui-mc-ink); }
.ui-mc__chip[aria-checked="true"] { background: var(--ui-mc-card); color: var(--ui-mc-ink); box-shadow: var(--ui-mc-shadow); }
.ui-mc__chip:disabled { opacity: 0.45; cursor: default; }
.ui-mc__chip:focus-visible { outline: 2px solid var(--ui-mc-focus); outline-offset: -2px; }
.ui-mc__n { font-variant-numeric: tabular-nums; color: var(--ui-mc-muted); }
/* The fleet keeps its own width – wider cards than on its own – and the inbox takes the rest right beside it */
.ui-mc__grid { display: grid; grid-template-columns: minmax(0, var(--ui-mc-fleet-w)) minmax(0, 1fr); align-items: start; gap: var(--ui-mc-gap); min-width: 0; }
.ui-mc .ui-agf { --ui-agf-main-w: 312px; --ui-agf-card-w: 272px; --ui-agf-gap: 48px; }
/* The fleet on a white card: its title row on top under a hairline, the agents below */
.ui-mc__panel { height: 100%; padding: 0 16px 16px; border-radius: var(--aui-radius-lg, 16px); background: var(--ui-mc-panel); box-shadow: var(--ui-mc-stroke); }
.ui-mc__panel .ui-agf__bar { margin: 0 -16px 16px; padding: 14px 16px; border-bottom: 1px solid var(--ui-mc-line); }
/* An open inbox card: who it's from and the answer in one quiet gray row, instead of a section under a hairline */
.ui-mc__side .ui-ai__more { display: flex; align-items: center; gap: 10px; margin: 0 10px 10px; padding: 6px 6px 6px 10px; border: 0; border-radius: calc(var(--aui-radius-sm, 7px) + 1px); background: var(--ui-mc-track); }
.ui-mc__side .ui-ai__agent { flex: 1; min-width: 0; overflow: hidden; white-space: nowrap; text-overflow: ellipsis; }
.ui-mc__side .ui-ai__actions { flex: none; margin-top: 0; }
.ui-mc__side .ui-ai__btn { height: 26px; padding: 0 10px; font-size: 12px; }
/* The inbox without its title row – its gray lane says what it holds – so it starts and ends with the card beside it */
.ui-mc__side .ui-ai__bar { display: none; }
.ui-mc__main, .ui-mc__side { min-width: 0; }
/* The inbox is exactly as tall as the agents beside it: its panel reaches their last card, and what doesn't fit scrolls inside it */
.ui-mc__grid { align-items: stretch; }
.ui-mc__side { position: relative; min-height: 240px; }
.ui-mc__side > .ui-ai { position: absolute; inset: 0; display: flex; flex-direction: column; }
.ui-mc__side .ui-ai__lanes { flex: 1; grid-template-rows: minmax(0, 1fr); align-items: stretch; min-height: 0; }
.ui-mc__side .ui-ai__lane { display: flex; flex-direction: column; min-height: 0; }
.ui-mc__side .ui-ai__cards { flex: 1; align-content: start; min-height: 0; margin: -1px; padding: 1px; overflow-y: auto; overscroll-behavior: contain; scrollbar-width: thin; }

/* ----- One type scale across all parts ----- */
/* Classic: section titles 14px, card titles 13px, everything under them 12.5px – as on the agent cards */
.ui-mc :is(.ui-rca__title, .ui-ai__heading, .ui-agf__title) { font-size: 14px; line-height: 20px; }
.ui-mc :is(.ui-ai__title, .ui-al__name) { font-size: 13px; line-height: 18px; }
.ui-mc .ui-ai__desc { font-size: 12.5px; line-height: 17px; }
.ui-mc .ui-ai__foot { font-size: 12.5px; line-height: 17px; margin-top: 2px; }
/* Inbox cards as compact as the agent cards beside them */
.ui-mc .ui-ai__card-main { gap: 4px; padding: 10px 12px; }

/* The summary strip gets the same clear hairline as the fleet's card: its own half pixel fades away when the block is scaled */
.ui-mc .ui-rca { box-shadow: var(--ui-mc-stroke); }
@container ui-mc (max-width: 860px) {
  .ui-mc__grid { grid-template-columns: minmax(0, 1fr); }
  /* Stacked, the inbox takes the height it needs */
  .ui-mc__side { min-height: 0; }
  .ui-mc__side > .ui-ai { position: static; }
}
@media (prefers-reduced-motion: reduce) {
  .ui-mc__chip { transition: none; }
}
:where(.dark, [data-theme="dark"]) .ui-mc {
  --ui-mc-ink: var(--aui-ink, #ededed);
  --ui-mc-text: var(--aui-muted, #a1a1a6);
  --ui-mc-muted: var(--aui-muted, #7c7c82);
  --ui-mc-track: var(--aui-subtle, #26262a);
  --ui-mc-card: #2e2e33;
  --ui-mc-panel: var(--aui-surface, #232326);
  --ui-mc-line: var(--aui-border, #2a2a2e);
  --ui-mc-shadow: 0 0 0 1px #34343a, 0 1px 2px rgba(0, 0, 0, 0.4);
  --ui-mc-stroke: var(--aui-shadow-card, 0 0 0 1px #2a2a2e, 0 1px 2px rgba(0, 0, 0, 0.4));
  --ui-mc-focus: var(--aui-focus, rgba(77, 141, 255, 0.8));
}
`;
