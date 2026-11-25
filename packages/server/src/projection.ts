/**
 * Read models derived from the event log: RunSummary, EvidenceCard and InboxItem.
 *
 * packages/core has the projection machinery (per-stream reducers committed with each event) but
 * no catalog projections yet, so this module folds catalog `FactoryEvent`s into the API v0 read
 * models itself. It is incremental (`apply` one event at a time, in log order) and pure: the same
 * log always gives the same read models. Every getter returns fresh copies.
 */
import { createHash } from "node:crypto";
import type {
  ArtifactManifest,
  BlockedInfo,
  BlockedReason,
  BoundArtifact,
  EventId,
  EvidenceCard,
  FactoryEvent,
  GateRow,
  GateSummary,
  InboxAction,
  InboxItem,
  Principal,
  RunDetailResponse,
  RunSummary,
  StageKind,
  StageRailItem,
  WorkItem,
  WorkItemLink,
} from "@agentrail/contracts";

const FINAL = new Set<string>([
  "succeeded",
  "no_op",
  "rejected",
  "failed",
  "expired",
  "canceled",
  "rolled_back",
]);

const BLOCKED_REASONS = new Set<string>([
  "gate_failed",
  "gate_error",
  "needs_connection",
  "budget_exceeded",
  "no_capacity",
  "waiting_on_dependency",
  "policy_denied",
  "conflict",
]);

type Mutable<T> = { -readonly [K in keyof T]: T[K] };

type GateTier = "static" | "execution" | "external" | "judge";

interface CardState {
  hash: string;
  rows: Map<string, GateRow>;
  /** Tiers of the gates in the latest pass, from `gate.pass_started.plan` (or guessed by kind). */
  tiers: Map<string, GateTier>;
  /** Gates the latest pass did not run because it stopped, with the reason. */
  notRun: Map<string, string>;
  recordedAt: Map<string, string>;
  verifiedAt?: string;
  verifier?: EvidenceCard["verifier"];
  /** Outcome of the latest pass over this hash, when one completed. */
  outcome?: "satisfied" | "failed" | "error" | "inconclusive";
  feedbackSent: boolean;
}

interface RunState {
  summary: Mutable<RunSummary>;
  workItemId: string;
  /** Log position of run.created, for stable newest-first ordering. */
  position: number;
  cards: Map<string, CardState>;
  /** Hashes in the order first seen. */
  cardOrder: string[];
  currentHash?: string;
  mainArtifact?: string;
  stageKinds: Map<string, StageKind>;
  /** The latest known kind and enforcement of each gate, for passes without a plan. */
  gateSpecs: Map<string, Pick<GateRow, "kind" | "enforcement">>;
  retriesMax?: number;
  statusSince: string;
  activeMs: number;
  /** Log positions of the run's events. */
  events: number[];
}

export interface ProjectionOptions {
  /** The local owner, who owns gate asks in solo mode. */
  owner: Principal;
}

/** Which run an event belongs to, if any. */
export function runIdOf(event: FactoryEvent): string | undefined {
  if (event.type === "artifact.recorded") return event.payload.manifest.producedBy.runId;
  const payload = event.payload as { runId?: unknown };
  if (typeof payload === "object" && payload !== null && typeof payload.runId === "string")
    return payload.runId;
  if (event.stream.startsWith("run:")) return event.stream.slice(4);
  return undefined;
}

const zeroGates = (): GateSummary => ({
  total: 0,
  passed: 0,
  failed: 0,
  advisory: 0,
  inconclusive: 0,
  error: 0,
  waived: 0,
  pending: 0,
});

/**
 * Counts of gate rows. Rows named in `notRun` (the pass stopped before them) count toward
 * `total` but not `pending`: they will not run on this version.
 */
export function summarizeGates(
  rows: Iterable<GateRow>,
  notRun: ReadonlySet<string> | ReadonlyMap<string, unknown> = new Set(),
): GateSummary {
  const s = zeroGates();
  for (const row of rows) {
    s.total++;
    if (row.state !== "done" || row.result === undefined) {
      if (!notRun.has(row.name)) s.pending++;
      continue;
    }
    const soft = row.enforcement === "advisory" || row.enforcement === "shadow";
    if (row.result === "pass") s.passed++;
    else if (row.result === "waived") s.waived++;
    else if (soft) s.advisory++;
    else if (row.result === "fail") s.failed++;
    else if (row.result === "error") s.error++;
    else s.inconclusive++;
  }
  return s;
}

function link(item: WorkItem): WorkItemLink {
  return {
    id: item.id,
    title: item.title,
    ...(item.source.externalId === undefined ? {} : { externalId: item.source.externalId }),
    ...(item.source.url === undefined ? {} : { url: item.source.url }),
    sourceType: item.source.type,
    domain: item.domain,
  };
}

function bound(hash: string, manifest: ArtifactManifest | undefined, version: number) {
  const artifact: Mutable<BoundArtifact> = {
    name: manifest?.name ?? "change",
    type: manifest?.type ?? "git/commit",
    hash,
    version,
  };
  const git = manifest?.git;
  if (git) {
    artifact.git = {
      repo: git.repo,
      commit: git.commit,
      ...(git.baseRef === undefined ? {} : { baseRef: git.baseRef }),
      ...(git.baseCommit === undefined ? {} : { baseCommit: git.baseCommit }),
      ...(git.patchId === undefined ? {} : { patchId: git.patchId }),
      ...(git.pullRequest === undefined ? {} : { pullRequest: git.pullRequest }),
    };
    if (git.pullRequest) {
      artifact.label = `PR #${git.pullRequest.number}`;
      if (git.pullRequest.url) artifact.url = git.pullRequest.url;
    }
  }
  return artifact;
}

function clone<T>(value: T): T {
  return structuredClone(value);
}

function elapsed(from: string, to: string) {
  const ms = Date.parse(to) - Date.parse(from);
  return Number.isFinite(ms) && ms > 0 ? ms : 0;
}

/**
 * The engine's tier for a gate kind (§5.5 "Order inside one pass"), for passes whose
 * `gate.pass_started` has no `plan`. Built-in execution gates run in the verifier sandbox.
 */
export function tierOfKind(kind: string): GateTier {
  if (kind === "llm_judge") return "judge";
  if (kind === "external_check" || kind === "builtin.required_checks") return "external";
  if (kind === "command" || kind === "builtin.fail_to_pass" || kind === "builtin.secret_scan")
    return "execution";
  return "static";
}

/** Why the engine did not run a gate: the same words `runGatePass` uses. */
export function notRunReason(tier: GateTier, stoppedAt: string | undefined): string {
  if (stoppedAt === undefined) return "Not run: the pass ended without a result for this gate.";
  return tier === "judge"
    ? `Not run: the judge runs only once every mandatory gate has passed, and ${stoppedAt} did not.`
    : `Not run: the pass stopped at ${stoppedAt}.`;
}

/** An incremental fold of the event log into API v0 read models. */
export function createProjection(options: ProjectionOptions) {
  const log: FactoryEvent[] = [];
  const positions = new Map<string, number>();
  const runs = new Map<string, RunState>();
  const workItems = new Map<string, WorkItem>();
  const artifacts = new Map<string, ArtifactManifest>();

  function card(run: RunState, hash: string): CardState {
    let c = run.cards.get(hash);
    if (!c) {
      c = {
        hash,
        rows: new Map(),
        tiers: new Map(),
        notRun: new Map(),
        recordedAt: new Map(),
        feedbackSent: false,
      };
      run.cards.set(hash, c);
      run.cardOrder.push(hash);
    }
    run.currentHash = hash;
    return c;
  }

  function rail(run: RunState, id: string): Mutable<StageRailItem> {
    let item = run.summary.stages.find((s) => s.id === id) as Mutable<StageRailItem> | undefined;
    if (!item) {
      item = { id, kind: run.stageKinds.get(id) ?? "agent", state: "pending" };
      run.summary.stages.push(item);
    }
    return item;
  }

  function touch(run: RunState, at: string) {
    run.summary.updatedAt = at;
    run.summary.time = {
      activeMs: run.activeMs,
      wallMs: elapsed(run.summary.createdAt, run.summary.completedAt ?? at),
    };
  }

  function applyToRun(run: RunState, e: FactoryEvent) {
    const s = run.summary;
    switch (e.type) {
      case "run.status_changed": {
        const p = e.payload;
        s.status = p.to;
        run.statusSince = e.occurredAt;
        if (p.reason === undefined) delete s.reason;
        else s.reason = p.reason;
        if (p.detail === undefined) delete s.detail;
        else s.detail = p.detail;
        if (p.waiting)
          s.waiting = { owner: p.waiting.owner, since: e.occurredAt, deadline: p.waiting.deadline };
        else delete s.waiting;
        if (p.to === "blocked") {
          const b = p.blocked ?? {};
          const info: Mutable<BlockedInfo> = {
            reason: (BLOCKED_REASONS.has(p.reason ?? "")
              ? p.reason
              : "gate_failed") as BlockedReason,
          };
          if (b.gate !== undefined) info.gate = b.gate;
          if (b.retriesUsed !== undefined)
            info.retries = { used: b.retriesUsed, max: run.retriesMax ?? b.retriesUsed };
          if (b.connection !== undefined) info.connection = b.connection;
          if (b.pool !== undefined) info.pool = b.pool;
          if (b.dependsOn !== undefined) info.dependsOn = b.dependsOn;
          if (b.conflictsWith !== undefined) info.conflictsWith = b.conflictsWith;
          s.blocked = info;
        } else delete s.blocked;
        if (p.stage) s.currentStage = p.stage.id;
        if (FINAL.has(p.to)) s.completedAt = e.occurredAt;
        else delete s.completedAt;
        break;
      }
      case "run.risk_classified":
        s.riskTier = e.payload.tier;
        break;
      case "run.input_requested":
        rail(run, e.payload.stage.id).state = "waiting";
        break;
      case "run.input_received":
        break;
      case "stage.started": {
        const p = e.payload;
        run.stageKinds.set(p.stage.id, p.kind);
        const item = rail(run, p.stage.id);
        item.kind = p.kind;
        item.state = "running";
        item.attempts = p.stage.attempt;
        s.currentStage = p.stage.id;
        if (p.isolation) s.isolation = p.isolation;
        if (p.pool) s.pool = p.pool;
        break;
      }
      case "stage.skipped": {
        const kind = e.payload.kind;
        if (kind !== undefined) run.stageKinds.set(e.payload.stage.id, kind);
        const item = rail(run, e.payload.stage.id);
        if (kind !== undefined) item.kind = kind;
        item.state = "skipped";
        item.note = `skipped (${e.payload.reason})`;
        break;
      }
      case "stage.completed": {
        const p = e.payload;
        const item = rail(run, p.stage.id);
        item.state = p.outcome === "succeeded" ? "done" : "failed";
        if (p.outcome === "canceled") item.note = "canceled";
        if (p.usage) {
          const cost = s.cost;
          cost.usd = Math.round((cost.usd + p.usage.costUsd) * 1e6) / 1e6;
          if (p.usage.inputTokens !== undefined)
            cost.inputTokens = (cost.inputTokens ?? 0) + p.usage.inputTokens;
          if (p.usage.outputTokens !== undefined)
            cost.outputTokens = (cost.outputTokens ?? 0) + p.usage.outputTokens;
          run.activeMs += p.usage.activeMs ?? 0;
        }
        break;
      }
      case "stage.retry_scheduled": {
        const p = e.payload;
        run.retriesMax = p.retriesMax;
        const item = rail(run, p.stage.id);
        item.attempts = p.stage.attempt;
        item.note = `retry ${p.retriesUsed} of ${p.retriesMax}`;
        if (p.feedback && run.currentHash) {
          const c = run.cards.get(run.currentHash);
          if (c) c.feedbackSent = true;
        }
        break;
      }
      case "artifact.recorded": {
        // The first artifact a run records is its main one; later versions share its name.
        const m = e.payload.manifest;
        run.mainArtifact ??= m.name;
        if (m.name === run.mainArtifact) card(run, m.hash);
        break;
      }
      case "gate.pass_started": {
        const p = e.payload;
        const c = card(run, p.artifactHash);
        delete c.outcome;
        c.notRun.clear();
        c.tiers.clear();
        const plan = new Map((p.plan ?? []).map((g) => [g.gate, g]));
        for (const gate of p.gates) {
          // The plan says what each gate is. Without one (events from before Wave 2), the
          // last known kind for this gate name, then a guess.
          const planned = plan.get(gate);
          const known = planned ?? run.gateSpecs.get(gate) ?? c.rows.get(gate);
          const kind = known?.kind ?? "command";
          const enforcement = known?.enforcement ?? "hard_mandatory";
          if (planned) run.gateSpecs.set(gate, { kind, enforcement });
          c.tiers.set(gate, planned?.tier ?? tierOfKind(kind));
          c.rows.set(gate, {
            name: gate,
            kind,
            enforcement,
            state: "pending",
            artifactHash: p.artifactHash,
          });
        }
        rail(run, p.stage.id);
        break;
      }
      case "gate.result_recorded": {
        const p = e.payload;
        const c = card(run, p.artifactHash);
        const row: Mutable<GateRow> = {
          name: p.gate,
          kind: p.kind,
          enforcement: p.enforcement,
          state: "done",
          result: p.result,
          artifactHash: p.artifactHash,
          cached: p.cached,
        };
        if (p.summary !== undefined) row.summary = p.summary;
        if (p.durationMs !== undefined) row.durationMs = p.durationMs;
        if (p.flaky !== undefined) row.flaky = p.flaky;
        if (p.findings !== undefined) row.findings = p.findings;
        if (p.metrics !== undefined) row.metrics = p.metrics;
        if (p.judge !== undefined) row.judge = p.judge;
        if (p.evidence.length > 0) row.evidence = p.evidence;
        c.rows.set(p.gate, row);
        c.notRun.delete(p.gate);
        run.gateSpecs.set(p.gate, { kind: p.kind, enforcement: p.enforcement });
        c.recordedAt.set(p.gate, e.occurredAt);
        c.verifiedAt = e.occurredAt;
        break;
      }
      case "gate.waived": {
        const p = e.payload;
        const row = run.cards.get(p.artifactHash)?.rows.get(p.gate);
        if (row) {
          row.result = "waived";
          row.state = "done";
          const by: Principal =
            e.actor.kind === "user"
              ? { kind: "user", id: e.actor.id }
              : { kind: "system", id: "unknown" };
          row.waiver = { by, reason: p.reason, at: e.occurredAt };
        }
        break;
      }
      case "gate.inconclusive_resolved": {
        const p = e.payload;
        const row = run.cards.get(p.artifactHash)?.rows.get(p.gate);
        if (row) {
          row.result = p.resolution;
          row.detail = `Resolved by a person: ${p.reason}`;
        }
        break;
      }
      case "gate.pass_completed": {
        const c = card(run, e.payload.artifactHash);
        c.outcome = e.payload.outcome;
        c.verifiedAt = e.occurredAt;
        // Gates still without a result did not run: the pass stopped before their tier
        // (§5.5), or the judge waited for mandatory gates that did not pass.
        for (const row of c.rows.values()) {
          if (row.state === "done") continue;
          const reason = notRunReason(
            c.tiers.get(row.name) ?? tierOfKind(row.kind),
            e.payload.stoppedAt,
          );
          c.notRun.set(row.name, reason);
          row.summary = "Not run";
          row.detail = reason;
        }
        break;
      }
      default:
        break;
    }
    touch(run, e.occurredAt);
  }

  function apply(event: FactoryEvent): boolean {
    if (positions.has(event.id)) return false;
    const position = log.length;
    log.push(event);
    positions.set(event.id, position);

    if (event.type === "work_item.created") {
      const item = event.payload.workItem;
      workItems.set(item.id, item);
      for (const run of runs.values())
        if (run.workItemId === item.id) run.summary.workItem = link(item);
    } else if (event.type === "work_item.classified") {
      const item = workItems.get(event.payload.workItemId);
      if (item) {
        if (event.payload.class !== undefined) item.class = event.payload.class;
        if (event.payload.riskTier !== undefined) item.riskTier = event.payload.riskTier;
      }
    } else if (event.type === "artifact.recorded") {
      artifacts.set(event.payload.manifest.hash, event.payload.manifest);
    }

    if (event.type === "run.created") {
      const p = event.payload;
      if (!runs.has(p.runId)) {
        const item = workItems.get(p.workItemId);
        const summary: Mutable<RunSummary> = {
          id: p.runId,
          workItem: item ? link(item) : { id: p.workItemId, title: p.workItemId },
          workflow: { name: p.template.name, version: p.template.version },
          status: "queued",
          initiator: p.initiator,
          stages: [],
          gates: zeroGates(),
          cost: { usd: 0 },
          time: { activeMs: 0, wallMs: 0 },
          createdAt: event.occurredAt,
          updatedAt: event.occurredAt,
        };
        if (item) summary.requester = item.requester;
        if (item?.riskTier) summary.riskTier = item.riskTier;
        if (p.parentRunId !== undefined) summary.parentRunId = p.parentRunId;
        if (p.retryOf !== undefined) summary.retryOf = p.retryOf;
        runs.set(p.runId, {
          summary,
          workItemId: p.workItemId,
          position,
          cards: new Map(),
          cardOrder: [],
          stageKinds: new Map(),
          gateSpecs: new Map(),
          statusSince: event.occurredAt,
          activeMs: 0,
          events: [],
        });
      }
    }

    const runId = runIdOf(event);
    const run = runId === undefined ? undefined : runs.get(runId);
    if (run) {
      run.events.push(position);
      applyToRun(run, event);
    }
    return true;
  }

  function currentCard(run: RunState) {
    return run.currentHash === undefined ? undefined : run.cards.get(run.currentHash);
  }

  function summaryOf(run: RunState): RunSummary {
    const s = clone(run.summary) as Mutable<RunSummary>;
    const c = currentCard(run);
    s.gates = c ? summarizeGates(c.rows.values(), c.notRun) : zeroGates();
    if (c) s.artifact = boundFor(run, c.hash);
    return s;
  }

  function boundFor(run: RunState, hash: string) {
    const manifest = artifacts.get(hash);
    const name = manifest?.name ?? "change";
    let version = 0;
    for (const h of run.cardOrder) {
      if ((artifacts.get(h)?.name ?? "change") === name) version++;
      if (h === hash) break;
    }
    return bound(hash, manifest, Math.max(version, 1));
  }

  function cardOf(run: RunState, c: CardState, index: number): EvidenceCard {
    const rows = [...c.rows.values()].map(clone);
    const summary = summaryOf(run);
    const history = run.cardOrder.slice(0, index).map((hash, i) => {
      const earlier = run.cards.get(hash) as CardState;
      const failed = [...earlier.rows.values()]
        .filter(
          (r) =>
            r.result !== undefined &&
            r.result !== "pass" &&
            r.result !== "waived" &&
            r.enforcement !== "advisory" &&
            r.enforcement !== "shadow",
        )
        .map((r) => r.name);
      const outcome =
        earlier.outcome === undefined
          ? "running"
          : earlier.outcome === "satisfied"
            ? "passed"
            : earlier.outcome === "error"
              ? "error"
              : "gate_failed";
      return {
        attempt: i + 1,
        outcome,
        summary:
          earlier.outcome === undefined
            ? "Gates still running"
            : failed.length === 0
              ? `Gates ${earlier.outcome}`
              : `Gates ${earlier.outcome}: ${failed.join(", ")}`,
        ...(failed.length === 0 ? {} : { failedGates: failed }),
        feedbackSent: earlier.feedbackSent,
      } as const;
    });
    const result: Mutable<EvidenceCard> = {
      runId: run.summary.id,
      workItem: summary.workItem,
      workflow: summary.workflow,
      approving: [boundFor(run, c.hash)],
      evidenceHash: evidenceHash(c.hash, rows),
      gates: rows,
      gateSummary: summarizeGates(rows, c.notRun),
      claims: [],
      cost: summary.cost,
      time: summary.time,
    };
    if (summary.riskTier) result.riskTier = summary.riskTier;
    if (c.verifiedAt) result.verifiedAt = c.verifiedAt;
    if (summary.isolation) result.verifier = { isolation: summary.isolation };
    if (history.length > 0) result.history = history;
    return result;
  }

  function inboxFor(run: RunState): InboxItem[] {
    const s = summaryOf(run);
    const owner = s.waiting?.owner ?? options.owner;
    const mine = owner.kind === options.owner.kind && owner.id === options.owner.id;
    const open: InboxAction = { id: "open", label: "Open run", href: `/runs/${s.id}` };
    const base = {
      title: s.workItem.title,
      run: { id: s.id, status: s.status, ...(s.reason === undefined ? {} : { reason: s.reason }) },
      workItem: s.workItem,
      workflow: s.workflow,
      ...(s.riskTier === undefined ? {} : { riskTier: s.riskTier }),
      owner,
      mine,
      stages: s.stages,
      gates: s.gates,
      cost: s.cost,
      time: s.time,
    };
    const items: InboxItem[] = [];
    if (FINAL.has(s.status)) return items;
    if (s.status === "blocked" && s.blocked) {
      const gateBlock = s.blocked.reason === "gate_failed" || s.blocked.reason === "gate_error";
      items.push({
        ...base,
        id: `blocked:${s.id}`,
        kind: "blocked",
        why: s.detail ?? `Blocked: ${s.blocked.reason}`,
        since: run.statusSince,
        actions: gateBlock
          ? [
              { ...open, primary: true },
              { id: "retry", label: "Re-run gates" },
            ]
          : [{ ...open, primary: true }],
        blocked: s.blocked,
      });
    }
    const c = currentCard(run);
    for (const row of c?.rows.values() ?? []) {
      if (row.result !== "inconclusive" || row.enforcement === "shadow") continue;
      items.push({
        ...base,
        id: `inconclusive:${s.id}:${row.name}:${row.artifactHash}`,
        kind: "inconclusive",
        why: `${row.name} could not decide${row.summary ? `: ${row.summary}` : ""}`,
        since: c?.recordedAt.get(row.name) ?? run.statusSince,
        actions: [
          { ...open, primary: true },
          { id: "retry", label: "Re-run gate" },
        ],
        gate: {
          name: row.name,
          enforcement: row.enforcement,
          result: "inconclusive",
          summary: row.summary ?? "The gate could not decide.",
          artifactHash: row.artifactHash,
        },
      });
    }
    return items;
  }

  const newestFirst = (a: RunState, b: RunState) =>
    b.summary.createdAt.localeCompare(a.summary.createdAt) || b.position - a.position;

  return {
    apply,
    /** Number of events folded so far. */
    size: () => log.length,
    /** Log position of an event id (0-based), or undefined when unknown. */
    position: (id: string) => positions.get(id),
    /** The id of the last event, if any. */
    head: (): EventId | undefined => log.at(-1)?.id,
    hasRun: (id: string) => runs.has(id),
    /** Events strictly after `after` (a log position, -1 for the start), optionally one run's. */
    eventsAfter(after: number, limit: number, runId?: string): FactoryEvent[] {
      if (runId === undefined) return log.slice(after + 1, after + 1 + limit).map(clone);
      const list = runs.get(runId)?.events ?? [];
      let lo = 0;
      let hi = list.length;
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if ((list[mid] as number) <= after) lo = mid + 1;
        else hi = mid;
      }
      return list.slice(lo, lo + limit).map((p) => clone(log[p] as FactoryEvent));
    },
    listRuns: (): RunSummary[] => [...runs.values()].sort(newestFirst).map(summaryOf),
    getRun(id: string): RunDetailResponse | undefined {
      const run = runs.get(id);
      if (!run) return undefined;
      const cards = run.cardOrder.map((hash, i) =>
        cardOf(run, run.cards.get(hash) as CardState, i),
      );
      return {
        run: summaryOf(run),
        evidence: cards.reverse(),
        events: run.events.map((p) => clone(log[p] as FactoryEvent)),
      };
    },
    inbox(): InboxItem[] {
      const items = [...runs.values()].flatMap(inboxFor);
      return items.sort((a, b) => a.since.localeCompare(b.since) || a.id.localeCompare(b.id));
    },
  };
}

export type Projection = ReturnType<typeof createProjection>;

/** A stable content hash of a card's gate rows, in the Sha256 format the schemas use. */
function evidenceHash(artifactHash: string, rows: GateRow[]): string {
  return `sha256:${sha256Hex(canonical({ artifactHash, rows }))}`;
}

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value !== null && typeof value === "object") {
    const keys = Object.keys(value).sort();
    return `{${keys
      .filter((k) => (value as Record<string, unknown>)[k] !== undefined)
      .map((k) => `${JSON.stringify(k)}:${canonical((value as Record<string, unknown>)[k])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}

function sha256Hex(text: string) {
  return createHash("sha256").update(text).digest("hex");
}
