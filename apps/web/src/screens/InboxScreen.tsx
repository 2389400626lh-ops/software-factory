/**
 * Inbox ("Needs you"): a queue of decisions, not a chat list (docs/ui/mockups-v0.html, frame 1).
 * Keyboard triage: J/K move, A approve, O open, X select. Bulk approve is guarded by model/bulk.ts.
 */
import { Link, useNavigate } from "@tanstack/react-router";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { GateSummary, RiskBadge, StageRail } from "@/components/bits";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Dialog } from "@/components/ui/dialog";
import { EmptyState } from "@/components/ui/empty-state";
import { Kbd } from "@/components/ui/kbd";
import { Skeleton } from "@/components/ui/skeleton";
import { TextArea } from "@/components/ui/text-area";
import { toast } from "@/components/ui/toaster";
import { type ConnectionState, NOT_AVAILABLE, type RunAction } from "@/data/client";
import {
  useConnection,
  useFactory,
  useInbox,
  useMe,
  useNow,
  usePeople,
  useRuns,
} from "@/data/react";
import { minutes, money, plural, relative } from "@/lib/format";
import { frictionFor } from "@/model/approval";
import { checkBulkApprove } from "@/model/bulk";
import {
  filterScope,
  groupInbox,
  keyToTriage,
  moveCursor,
  reconcileCursor,
  sectionLabel,
  toggleSelected,
  triageOrder,
} from "@/model/inbox";
import { BLOCKED } from "@/model/states";
import type { InboxItem, Principal, SemanticState } from "@/model/types";
import { usePrefs } from "@/theme/prefs";

type Prompt = { kind: "answer" | "guide"; item: InboxItem } | null;

/** Typing in a field or working in a dialog must never trigger triage keys. */
function keysBelongElsewhere(e: KeyboardEvent): boolean {
  const t = e.target as HTMLElement | null;
  if (
    t?.closest(
      "input:not([type='checkbox']), textarea, select, [contenteditable='true'], [role='grid'], [role='listbox']",
    )
  )
    return true;
  return document.querySelector("dialog[open]") !== null;
}

export function InboxScreen() {
  const inbox = useInbox();
  const runs = useRuns();
  const me = useMe();
  const people = usePeople();
  const { client } = useFactory();
  const { scope } = usePrefs();
  const navigate = useNavigate();
  const now = useNow(1000);
  const connection = useConnection();

  const items = useMemo(
    () => filterScope(inbox.data ?? [], scope, me.id),
    [inbox.data, scope, me.id],
  );
  const groups = useMemo(() => groupInbox(items), [items]);
  const order = useMemo(() => triageOrder(groups), [groups]);
  const [cursor, setCursor] = useState<string | null>(null);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [prompt, setPrompt] = useState<Prompt>(null);
  const prevOrder = useRef<string[]>([]);
  const rowRefs = useRef(new Map<string, HTMLLIElement>());

  // biome-ignore lint/correctness/useExhaustiveDependencies: reconcile only when the order changes
  useEffect(() => {
    setCursor((c) => reconcileCursor(order, c, prevOrder.current));
    setSelected((s) => new Set([...s].filter((id) => order.includes(id))));
    prevOrder.current = order;
  }, [order.join("|")]);

  useEffect(() => {
    if (cursor) rowRefs.current.get(cursor)?.scrollIntoView({ block: "nearest" });
  }, [cursor]);

  const byId = useMemo(() => new Map(items.map((i) => [i.id, i])), [items]);

  const caps = client.capabilities;
  const open = useCallback(
    (item: InboxItem) =>
      navigate({
        to: "/runs/$runId",
        params: { runId: item.runId },
        search: { tab: tabFor(item) },
      }),
    [navigate],
  );

  const approve = useCallback(
    async (item: InboxItem) => {
      if (item.section !== "approvals") {
        open(item);
        return;
      }
      if (!caps.decide) {
        toast.info("Approving isn't available yet", { description: NOT_AVAILABLE });
        return;
      }
      const friction = frictionFor(item.risk);
      if (!friction.oneClick) {
        toast.info(`${item.risk === "high" ? "High" : "Medium"} risk: decide in the run`, {
          description:
            item.risk === "high"
              ? "Open the diff, type a reason; a second person must approve."
              : "Open the diff of this version first.",
        });
        open(item);
        return;
      }
      if (!item.artifactHash) return;
      const r = await client.decide({
        runId: item.runId,
        decision: "approve",
        artifactHash: item.artifactHash,
      });
      if (r.ok)
        toast.success("Approved", {
          description: `${item.title} · bound to ${item.artifactHash.slice(7, 11)}…`,
        });
      else toast.error("Can't approve", { description: r.error });
    },
    [client, open, caps],
  );

  const runAction = useCallback(
    async (item: InboxItem) => {
      if (item.section === "inconclusive" || item.section === "overrides") {
        const r = await client.act(
          item.runId,
          item.gate ? { kind: "rerun_gate", gate: item.gate.name } : { kind: "rerun_gate" },
        );
        if (r.ok) toast.success(`Re-running ${item.gate?.name ?? "the gates"}`);
        else toast.error(r.error);
        return;
      }
      if (item.section === "questions") return setPrompt({ kind: "answer", item });
      if (item.section === "stale") return open(item);
      if (item.section !== "blocked" || !item.blocked) return open(item);
      const action = BLOCKED[item.blocked.reason].action.id;
      if (action === "guide") return setPrompt({ kind: "guide", item });
      if (action === "connect") {
        const r = await client.act(item.runId, { kind: "connect", connection: "sentry" });
        if (r.ok)
          toast.success("Sentry connected", {
            description: "The investigation resumes with the new grant.",
          });
        else toast.error(r.error);
        return;
      }
      if (action === "rerun_gate" || action === "reroute") {
        const r = await client.act(
          item.runId,
          action === "reroute" ? { kind: "reroute", pool: "laptop" } : { kind: "rerun_gate" },
        );
        if (r.ok)
          toast.success(action === "reroute" ? "Re-routed to pool laptop" : "Gate re-running");
        else toast.error(r.error);
        return;
      }
      open(item);
    },
    [client, open],
  );

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (keysBelongElsewhere(e)) return;
      const action = keyToTriage(e);
      if (!action) return;
      // Arrow keys and Enter keep their normal job on buttons and links
      if (
        (e.key === "Enter" || e.key.startsWith("Arrow")) &&
        (e.target as HTMLElement).closest("button, a")
      )
        return;
      e.preventDefault();
      const item = cursor ? byId.get(cursor) : undefined;
      switch (action) {
        case "next":
          return setCursor((c) => moveCursor(order, c, 1));
        case "prev":
          return setCursor((c) => moveCursor(order, c, -1));
        case "select":
          if (item) setSelected((s) => toggleSelected(s, item.id));
          return;
        case "open":
          if (item) open(item);
          return;
        case "approve":
          if (item) approve(item);
          return;
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [cursor, order, byId, open, approve]);

  const selectedItems = [...selected]
    .map((id) => byId.get(id))
    .filter((i): i is InboxItem => i !== undefined);
  const bulk = useMemo(() => {
    if (!caps.bulkApprove) return { ok: false as const, reasons: [NOT_AVAILABLE], rowProblems: {} };
    const rows = selectedItems
      .filter((i) => i.section === "approvals")
      .map((i) => runs.data?.find((r) => r.id === i.runId))
      .filter((r) => r !== undefined);
    if (rows.length !== selectedItems.length) {
      return {
        ok: false as const,
        reasons: ["Only approvals can be bulk approved"],
        rowProblems: {},
      };
    }
    return checkBulkApprove(rows, me);
  }, [selectedItems, runs.data, me, caps]);

  const bulkApprove = async () => {
    const r = await client.bulkApprove(
      selectedItems.map((i) => ({ runId: i.runId, artifactHash: i.artifactHash ?? "" })),
    );
    if (r.ok) {
      toast.success(`Approved ${plural(r.value.approved.length, "run")}`);
      setSelected(new Set());
    } else toast.error("Bulk approve refused", { description: r.error });
  };

  return (
    <div className="sf-page sf-inbox">
      <header className="sf-page__head">
        <h1>Needs you</h1>
        <span className="sf-muted">
          {scope === "team" ? "Everything the team must decide" : "What you must decide"}
        </span>
      </header>

      {selected.size > 0 && (
        <section className="sf-bulkbar" aria-label="Selection">
          <span>{plural(selected.size, "item")} selected</span>
          <Button size="sm" variant="primary" disabled={!bulk.ok} onClick={bulkApprove}>
            Approve {selected.size}
          </Button>
          <span className="sf-muted sf-bulkbar__why">
            {bulk.ok ? "Same template, low risk, every gate passing" : bulk.reasons.join(" · ")}
          </span>
          <Button size="sm" variant="ghost" onClick={() => setSelected(new Set())}>
            Clear
          </Button>
        </section>
      )}

      {inbox.error && !inbox.data ? (
        <EmptyState title="Couldn't load the Inbox" text={inbox.error} tall />
      ) : inbox.loading ? (
        <div className="sf-stack">
          <Skeleton height={44} />
          <Skeleton height={44} />
          <Skeleton height={44} />
        </div>
      ) : groups.length === 0 ? (
        <EmptyState
          title="Nothing needs you"
          text={
            scope === "mine"
              ? "Switch to Team to see what others are deciding."
              : "Every run is moving on its own."
          }
          tall
        />
      ) : (
        groups.map((g) => (
          <section
            key={g.section}
            className="sf-inbox__section"
            aria-labelledby={`sec-${g.section}`}
          >
            <h2 id={`sec-${g.section}`} className="sf-h sf-inbox__sechead">
              {sectionLabel(g.section, scope)} · {g.items.length}
            </h2>
            <ul className="sf-inbox__list">
              {g.items.map((item) => (
                <InboxRow
                  key={item.id}
                  ref={(el) => {
                    if (el) rowRefs.current.set(item.id, el);
                    else rowRefs.current.delete(item.id);
                  }}
                  item={item}
                  me={me}
                  people={people}
                  now={now}
                  active={item.id === cursor}
                  selected={selected.has(item.id)}
                  onFocus={() => setCursor(item.id)}
                  onToggle={() => setSelected((s) => toggleSelected(s, item.id))}
                  onApprove={() => approve(item)}
                  onOpen={() => open(item)}
                  onAction={() => runAction(item)}
                  canAct={actionAllowed(item, caps.actions, caps.decide)}
                />
              ))}
            </ul>
          </section>
        ))
      )}

      <footer className="sf-keys">
        <span>
          <Kbd>J</Kbd> <Kbd>K</Kbd> move
        </span>
        <span>
          <Kbd>A</Kbd> approve
        </span>
        <span>
          <Kbd>O</Kbd> open
        </span>
        <span>
          <Kbd>X</Kbd> select
        </span>
        <span>
          <Kbd keys={["mod", "K"]} /> commands
        </span>
        <span className="sf-keys__live">
          {CONNECTION[connection]} · synced{" "}
          {inbox.syncedAt ? `${Math.max(0, Math.round((now - inbox.syncedAt) / 1000))}s ago` : "…"}
        </span>
      </footer>

      {prompt && (
        <PromptDialog
          prompt={prompt}
          onClose={() => setPrompt(null)}
          onSend={async (text) => {
            const r = await client.act(prompt.item.runId, { kind: prompt.kind, text });
            if (r.ok) {
              toast.success(
                prompt.kind === "answer"
                  ? "Answer sent; the run resumes"
                  : "Guidance sent: one more attempt",
              );
              setPrompt(null);
            } else toast.error(r.error);
          }}
        />
      )}
    </div>
  );
}

type RowProps = {
  item: InboxItem;
  me: Principal;
  people: Map<string, Principal>;
  now: number;
  active: boolean;
  selected: boolean;
  onFocus: () => void;
  onToggle: () => void;
  onApprove: () => void;
  onOpen: () => void;
  onAction: () => void;
  /** The client can carry out the row's main action */
  canAct: boolean;
  ref: (el: HTMLLIElement | null) => void;
};

const ICON: Record<InboxItem["section"], { glyph: string; s: SemanticState }> = {
  approvals: { glyph: "●", s: "waiting" },
  stale: { glyph: "↻", s: "stale" },
  questions: { glyph: "?", s: "running" },
  overrides: { glyph: "⚑", s: "waiting" },
  inconclusive: { glyph: "?", s: "waiting" },
  blocked: { glyph: "✕", s: "blocked" },
};

const CONNECTION: Record<ConnectionState, string> = {
  live: "live",
  connecting: "connecting",
  reconnecting: "reconnecting",
  offline: "offline",
};

const RUN_HERE: ReadonlySet<string> = new Set(["guide", "connect", "rerun_gate", "reroute"]);

/** Gate asks open on the Gates tab; everything else on the decision view. */
function tabFor(item: InboxItem): "gates" | "decision" {
  return item.section === "inconclusive" || item.section === "overrides" || item.gate
    ? "gates"
    : "decision";
}

/** Can this client carry out the row's main action? Rows whose action it can't do are disabled. */
function actionAllowed(
  item: InboxItem,
  actions: ReadonlySet<RunAction["kind"]>,
  decide: boolean,
): boolean {
  switch (item.section) {
    case "approvals":
      return decide;
    case "stale":
      return true;
    case "questions":
      return actions.has("answer");
    case "overrides":
    case "inconclusive":
      return actions.has("rerun_gate");
    case "blocked": {
      if (!item.blocked) return false;
      // guide, connect, rerun_gate and reroute run here; any other action opens the run
      const id = BLOCKED[item.blocked.reason].action.id;
      return !RUN_HERE.has(id) || actions.has(id as RunAction["kind"]);
    }
  }
}

function InboxRow({
  item,
  me,
  people,
  now,
  active,
  selected,
  onFocus,
  onToggle,
  onApprove,
  onOpen,
  onAction,
  canAct,
  ref,
}: RowProps) {
  const mine = item.assigneeIds.includes(me.id);
  const icon =
    item.section === "blocked" && item.blocked
      ? { glyph: BLOCKED[item.blocked.reason].glyph, s: "blocked" as const }
      : ICON[item.section];
  const riskState: SemanticState =
    item.risk === "high" ? "fail" : item.risk === "medium" ? "waiting" : "pass";
  const others = item.assigneeIds
    .filter((id) => id !== me.id)
    .map((id) => people.get(id)?.handle ?? id);
  const oneClick = frictionFor(item.risk).oneClick;
  return (
    <li
      ref={ref}
      className="sf-row"
      data-active={active || undefined}
      data-selected={selected || undefined}
      onFocus={onFocus}
    >
      <Checkbox
        aria-label={`Select ${item.title}`}
        checked={selected}
        onChange={onToggle}
        className="sf-row__check"
      />
      <span
        className="sf-row__icon sf-s"
        data-s={item.section === "approvals" ? riskState : icon.s}
        aria-hidden="true"
      >
        {icon.glyph}
      </span>
      <div className="sf-row__body">
        <Link
          to="/runs/$runId"
          params={{ runId: item.runId }}
          search={{ tab: tabFor(item) }}
          className="sf-row__title"
        >
          {item.section === "questions" && item.question ? `“${item.question.text}”` : item.title}
        </Link>
        <div className="sf-row__meta">
          <code>
            {item.template.name} v{item.template.version}
          </code>
          {item.section === "approvals" && (
            <>
              <RiskBadge risk={item.risk} />
              <StageRail stages={item.stages} />
              <GateSummary gates={item.gates} />
              <span className="sf-mono">
                {money(item.costUsd)} · {minutes(item.agentMinutes)}
              </span>
              {item.quorum && item.quorum.need > 1 && (
                <span>
                  {item.quorum.need} of {"{"}
                  {item.quorum.group}
                  {"}"} ·{" "}
                  {mine
                    ? `you + ${Math.max(0, item.quorum.need - item.quorum.have - 1)} more`
                    : `${item.quorum.have}/${item.quorum.need}`}
                </span>
              )}
              {item.escalateAt && <span>escalates {relative(item.escalateAt, now)}</span>}
              {!mine && <span className="sf-muted">for {others.join(", ") || "others"}</span>}
            </>
          )}
          {item.section === "stale" && item.interdiff && (
            <>
              <span className="sf-s" data-s="stale">
                your approval went stale: {item.interdiff.why}
              </span>
              <span className="sf-mono">
                +{item.interdiff.added} −{item.interdiff.removed} in{" "}
                {plural(item.interdiff.files, "file")}
              </span>
            </>
          )}
          {(item.section === "inconclusive" || item.section === "overrides") && item.gate && (
            <>
              <code className="sf-s" data-s="waiting">
                {item.gate.name}: {item.gate.result}
              </code>
              <span>{item.gate.summary}</span>
              {item.why && <span className="sf-muted">{item.why}</span>}
            </>
          )}
          {item.section === "questions" && item.question && (
            <span>
              {item.title} · asked {relative(item.question.askedAt, now)} · run is waiting
            </span>
          )}
          {item.section === "blocked" && item.blocked && (
            <>
              <code className="sf-s" data-s="blocked">
                {item.blocked.reason}
              </code>
              <span>{item.blocked.detail}</span>
              <span className="sf-muted">
                owner{" "}
                {mine ? "you" : (people.get(item.blocked.ownerId)?.handle ?? item.blocked.ownerId)}
              </span>
            </>
          )}
        </div>
      </div>
      <div className="sf-row__actions">
        {item.section === "approvals" && (
          <Button
            size="sm"
            variant={oneClick && mine && canAct ? "primary" : "secondary"}
            onClick={onApprove}
            disabled={!mine || !canAct}
            title={canAct ? undefined : NOT_AVAILABLE}
          >
            {oneClick ? "Approve" : "Decide"} <Kbd>A</Kbd>
          </Button>
        )}
        {item.section === "stale" && (
          <Button size="sm" variant="secondary" onClick={onAction}>
            Review interdiff
          </Button>
        )}
        {item.section === "questions" && (
          <Button size="sm" variant="secondary" onClick={onAction} disabled={!mine || !canAct}>
            Answer
          </Button>
        )}
        {(item.section === "inconclusive" || item.section === "overrides") && (
          <Button size="sm" variant="secondary" onClick={onAction} disabled={!canAct}>
            Re-run gate
          </Button>
        )}
        {item.section === "blocked" && item.blocked && (
          <Button size="sm" variant="secondary" onClick={onAction} disabled={!mine || !canAct}>
            {BLOCKED[item.blocked.reason].action.label}
          </Button>
        )}
        <Button size="sm" variant="ghost" onClick={onOpen}>
          Open <Kbd>O</Kbd>
        </Button>
      </div>
    </li>
  );
}

function PromptDialog({
  prompt,
  onClose,
  onSend,
}: {
  prompt: NonNullable<Prompt>;
  onClose: () => void;
  onSend: (text: string) => void;
}) {
  const [text, setText] = useState("");
  const answer = prompt.kind === "answer";
  return (
    <Dialog
      open
      onOpenChange={(o) => !o && onClose()}
      title={answer ? "Answer the agent" : "Guide the next attempt"}
      description={
        answer
          ? prompt.item.question?.text
          : `${prompt.item.title}: ${prompt.item.blocked?.detail ?? ""}`
      }
      footer={
        <>
          <Button variant="secondary" onClick={onClose}>
            Cancel
          </Button>
          <Button
            variant="primary"
            disabled={text.trim().length === 0}
            onClick={() => onSend(text)}
          >
            {answer ? "Send answer" : "Send guidance"}
          </Button>
        </>
      }
    >
      <TextArea
        label={answer ? "Your answer" : "What should the agent try?"}
        hint={
          answer
            ? "It's recorded as a Decision, so the question isn't asked again."
            : "Goes to the agent as one more attempt, in a fresh sandbox."
        }
        value={text}
        onChange={(e) => setText(e.target.value)}
        onSubmitShortcut={(v) => v.trim() && onSend(v)}
        minRows={3}
        data-autofocus
      />
    </Dialog>
  );
}
