/**
 * The context pack assembler: what a stage's agent is given to read, within a token budget
 * (architecture plan §5.8).
 *
 * A pack is a pure function of a view and a request: the same view and the same request give the
 * same pack, byte for byte, with the same digest. It says which position it was read at, so it
 * can be built again later from the log (`model.at(pack.asOf.position)`).
 *
 * What goes in, in this order (the `tier`):
 *
 * 0. `pinned`: texts the caller brings, in the order given: the work item, the repository's
 *    AGENTS.md table of contents.
 * 1. `seeds`: the records the work item links to, in the order given.
 * 2. What the seeds need: the records they depend on or were derived from, and the records that
 *    block them, two steps out at most.
 * 3. Conventions that apply to the repository and paths.
 * 4. Decisions and specs that apply.
 * 5. Runbooks that apply.
 * 6. Run summaries and 7. notes that apply and are related: they have a word of the request's
 *    text, or they are scoped to paths that overlap the request's. A few of each at most.
 *
 * Inside tiers 3 to 7: the narrower scope first (paths, then repository, then team), then the
 * better text match, then the most recently written, then by id.
 *
 * A retired record is never packed. A superseded record is never packed either: where a seed or
 * a relation names one, the record that replaced it is packed in its place.
 *
 * The budget is filled in that order. An item that doesn't fit is left out, and the pack says so
 * (`omitted`, with what it would have cost); the items after it are still tried, so a small one
 * can use what is left. Tiers 0 to 2 are what the work was linked to, so one of those that
 * doesn't fit is cut to fit instead, when enough of the budget is left to say something. A cut
 * item takes all that is left.
 */
import type {
  Actor,
  ContextRecordKind,
  ContextRelation,
  ContextReservationHolder,
  ContextScope,
  EventId,
  Sha256,
} from "@agentrail/contracts";
import type { PathConflict } from "./domain.ts";
import type { ContextRecord, ContextView, Position } from "./model.ts";
import { type PathOverlap, parsePathGlobs } from "./paths.ts";
import { canonical, sha256, validId, validRepository } from "./records.ts";
import { scopeApplies, textScore, words } from "./search.ts";

export const PACK_LIMITS = {
  /** Most pinned texts, and the longest one in characters. */
  pinned: 16,
  pinnedText: 65_536,
  seeds: 64,
  /** Longest request text, and the most distinct words of it that are used. */
  text: 256,
  terms: 8,
  /** How far relations are followed from a seed. */
  relationDepth: 2,
  /** Most records reached through relations. */
  related: 32,
  runSummaries: 5,
  notes: 10,
  /** Most records considered at all. */
  candidates: 256,
  /** Most omissions listed. `omittedCount` counts them all. */
  omitted: 50,
  /** A linked item is cut to fit only when at least this many tokens are left. */
  minCutTokens: 48,
} as const;

export type PackRequest = {
  /** The most tokens the pack's text may take, by `estimate`. */
  budget: { tokens: number };
  /** Where the stage works. Without a repository only the team's records apply. */
  repository?: string;
  paths?: readonly string[];
  /** Records the work item links to. */
  seeds?: readonly string[];
  /** What the work is about (the work item's title): relates run summaries and notes, and ranks. */
  text?: string;
  /** Texts the caller brings, packed first. `id` names each one in the pack. */
  pinned?: readonly { id: string; title: string; text: string }[];
  /**
   * Counts a text's tokens. It must give the same number for the same text. Default
   * `estimateTokens`. With another counter the pack still fits: it is checked whole at the end.
   */
  estimate?: (text: string) => number;
};

export type PackReason =
  | { rule: "pinned" }
  | { rule: "seed" }
  /** Reached from `from`: `out` is `from`'s own relation, `in` a relation that names `from`. */
  | {
      rule: "relation";
      relation: ContextRelation["type"];
      from: string;
      direction: "out" | "in";
      depth: number;
    }
  /** Its scope applies. `paths`: the globs that overlap. `score`: the text match. */
  | { rule: "scope"; level: ContextScope["level"]; paths?: PathOverlap[]; score: number };

export type PackItem = {
  tier: number;
  source: "pinned" | "record";
  id: string;
  title: string;
  why: PackReason;
  /** What the item costs: its text and the blank line after it. */
  tokens: number;
  /** The item as it stands in the pack's text. */
  text: string;
  /** The body was cut to fit the budget. */
  cut: boolean;
  /** For a record: which one, at which revision, and who wrote that revision. */
  kind?: ContextRecordKind;
  revision?: number;
  digest?: Sha256;
  by?: Actor;
};

export type PackOmission = {
  id: string;
  kind?: ContextRecordKind;
  why: "over_budget" | "over_limit" | "retired" | "superseded" | "missing";
  /** `over_budget`: what it would have cost, and what was left. */
  tokens?: number;
  left?: number;
  /** `superseded`: the records packed in its place. */
  supersededBy?: string[];
};

export type ContextPack = {
  /** The view the pack was read at. */
  asOf: { position: Position; event?: EventId };
  budget: { tokens: number; used: number };
  items: PackItem[];
  omitted: PackOmission[];
  omittedCount: number;
  /** The items' texts, a blank line between them. */
  text: string;
  /** The SHA-256 of the canonical JSON of everything above. */
  digest: Sha256;
};

export type PackResult =
  | { ok: true; pack: ContextPack }
  | { ok: false; error: "invalid_request"; detail: string };

/**
 * A token count that needs no tokenizer: a third of the text's UTF-8 bytes, rounded up. It runs
 * high for English prose (about four bytes a token), so a pack that fits by this count fits.
 */
export function estimateTokens(text: string): number {
  return Math.ceil(Buffer.byteLength(text, "utf8") / 3);
}

const KIND: Record<ContextRecordKind, { label: string; tier: number }> = {
  convention: { label: "Convention", tier: 3 },
  decision: { label: "Decision", tier: 4 },
  spec: { label: "Spec", tier: 4 },
  runbook: { label: "Runbook", tier: 5 },
  run_summary: { label: "Run summary", tier: 6 },
  note: { label: "Note", tier: 7 },
};

const scopeText = (scope: ContextScope) =>
  scope.level === "team"
    ? "team"
    : scope.level === "repository"
      ? scope.repository
      : `${scope.repository}: ${scope.paths.join(", ")}`;

const actorText = (actor: Actor) =>
  actor.kind === "user"
    ? actor.id
    : actor.kind === "agent"
      ? `an agent in run ${actor.runId}`
      : actor.kind === "system"
        ? `the factory (${actor.component})`
        : `the effector ${actor.name}`;

const CUT = "\n\n[cut to fit the budget]";

/** A record as it reads in a pack: a heading, one line saying what it is, then the body. */
export function renderRecord(record: ContextRecord, body = record.content.body): string {
  const { id, kind, revision, digest, content, written } = record;
  const what = `[${id}, revision ${revision} (${digest.slice(0, 19)}), scope ${scopeText(content.scope)}, written by ${actorText(written.by)}]`;
  return `## ${KIND[kind].label}: ${content.title}\n${what}\n\n${body}`.trimEnd();
}

type Candidate =
  | { tier: 0; id: string; title: string; why: PackReason; body: string }
  | { tier: number; id: string; title: string; why: PackReason; record: ContextRecord };

const invalid = (detail: string): PackResult => ({ ok: false, error: "invalid_request", detail });
const order = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

export function assemblePack(view: ContextView, request: PackRequest): PackResult {
  const { budget, repository, paths, seeds = [], text = "", pinned = [] } = request;
  const estimate = request.estimate ?? estimateTokens;
  if (!Number.isSafeInteger(budget?.tokens) || budget.tokens < 0)
    return invalid("the budget is a whole number of tokens, 0 or more");
  if (repository !== undefined && !validRepository(repository))
    return invalid("the repository is not '<owner>/<name>'");
  if (paths !== undefined) {
    if (repository === undefined) return invalid("paths need a repository");
    const parsed = parsePathGlobs(paths);
    if (!parsed.ok) return invalid(parsed.error);
  }
  if (!Array.isArray(seeds) || seeds.length > PACK_LIMITS.seeds || !seeds.every(validId))
    return invalid(`at most ${PACK_LIMITS.seeds} seeds, each a record id`);
  if (typeof text !== "string" || text.length > PACK_LIMITS.text)
    return invalid(`the text has at most ${PACK_LIMITS.text} characters`);
  if (
    !Array.isArray(pinned) ||
    pinned.length > PACK_LIMITS.pinned ||
    pinned.some(
      (p) =>
        typeof p?.id !== "string" ||
        typeof p.title !== "string" ||
        typeof p.text !== "string" ||
        p.text.length > PACK_LIMITS.pinnedText,
    )
  )
    return invalid(
      `at most ${PACK_LIMITS.pinned} pinned texts of ${PACK_LIMITS.pinnedText} characters`,
    );

  const terms = words(text, PACK_LIMITS.terms);
  const candidates: Candidate[] = [];
  const omitted: PackOmission[] = [];
  /** Every record id dealt with: packed, or left out with a reason. */
  const seen = new Set<string>();

  for (const { id, title, text: body } of pinned)
    candidates.push({ tier: 0, id, title, why: { rule: "pinned" }, body });

  /**
   * Takes a record a seed or a relation names. A retired or missing one is left out with the
   * reason; a superseded one is left out and the records that replaced it are taken in its place.
   * Returns the records taken, to follow their relations.
   */
  function take(id: string, tier: number, why: PackReason): ContextRecord[] {
    if (seen.has(id)) return [];
    seen.add(id);
    const record = view.get(id);
    if (!record) {
      omitted.push({ id, why: "missing" });
      return [];
    }
    if (record.status === "retired") {
      omitted.push({ id, kind: record.kind, why: "retired" });
      return [];
    }
    if (record.supersededBy.length > 0) {
      const by = [...record.supersededBy].sort(order);
      omitted.push({ id, kind: record.kind, why: "superseded", supersededBy: by });
      const depth = why.rule === "relation" ? why.depth : 0;
      return by.flatMap((other) =>
        take(other, tier, {
          rule: "relation",
          relation: "supersedes",
          from: id,
          direction: "in",
          depth,
        }),
      );
    }
    candidates.push({ tier, id, title: record.content.title, why, record });
    return [record];
  }

  let frontier = seeds.flatMap((id) => take(id, 1, { rule: "seed" }));
  let related = 0;
  for (let depth = 1; depth <= PACK_LIMITS.relationDepth && frontier.length > 0; depth++) {
    const next: ContextRecord[] = [];
    for (const from of frontier) {
      const edges = [
        ...view
          .outgoing(from.id)
          .filter((e) => e.type === "depends_on" || e.type === "derived_from")
          .map((e) => ({ id: e.to, relation: e.type, direction: "out" as const })),
        ...view
          .incoming(from.id)
          .filter((e) => e.type === "blocks")
          .map((e) => ({ id: e.from, relation: e.type, direction: "in" as const })),
      ];
      for (const { id, relation, direction } of edges) {
        if (seen.has(id)) continue;
        if (related >= PACK_LIMITS.related) {
          seen.add(id);
          omitted.push({ id, why: "over_limit" });
          continue;
        }
        related++;
        next.push(...take(id, 2, { rule: "relation", relation, from: from.id, direction, depth }));
      }
    }
    frontier = next;
  }

  const narrow = { team: 0, repository: 1, paths: 2 } as const;
  const scoped: { record: ContextRecord; tier: number; score: number; why: PackReason }[] = [];
  for (const record of view.records()) {
    if (seen.has(record.id) || record.status === "retired" || record.supersededBy.length > 0)
      continue;
    const { scope } = record.content;
    // With no repository named, only what the whole team shares applies.
    if (repository === undefined && scope.level !== "team") continue;
    const applies = scopeApplies(scope, repository, paths);
    if (!applies.applies) continue;
    const score = textScore(record.content, terms, false);
    const { tier } = KIND[record.kind];
    // Run summaries and notes are many: only the related ones are worth a prompt's room.
    if (tier >= 6 && score === 0 && !applies.paths) continue;
    const why: PackReason = {
      rule: "scope",
      level: applies.level,
      ...(applies.paths ? { paths: applies.paths } : {}),
      score,
    };
    scoped.push({ record, tier, score, why });
  }
  scoped.sort(
    (a, b) =>
      a.tier - b.tier ||
      narrow[b.record.content.scope.level] - narrow[a.record.content.scope.level] ||
      b.score - a.score ||
      b.record.written.position - a.record.written.position ||
      order(a.record.id, b.record.id),
  );
  const perKind = new Map<ContextRecordKind, number>();
  for (const { record, tier, why } of scoped) {
    const n = (perKind.get(record.kind) ?? 0) + 1;
    perKind.set(record.kind, n);
    const cap =
      record.kind === "run_summary"
        ? PACK_LIMITS.runSummaries
        : record.kind === "note"
          ? PACK_LIMITS.notes
          : Number.POSITIVE_INFINITY;
    if (n > cap || candidates.length >= PACK_LIMITS.candidates)
      omitted.push({ id: record.id, kind: record.kind, why: "over_limit" });
    else candidates.push({ tier, id: record.id, title: record.content.title, why, record });
  }

  const items: PackItem[] = [];
  let used = 0;
  const render = (c: Candidate, body?: string) =>
    "record" in c ? renderRecord(c.record, body) : `## ${c.title}\n\n${body ?? c.body}`.trimEnd();
  const cost = (itemText: string) => estimate(`${itemText}\n\n`);
  for (const candidate of candidates) {
    const left = budget.tokens - used;
    let itemText = render(candidate);
    let tokens = cost(itemText);
    let cut = false;
    if (tokens > left && candidate.tier <= 2 && left >= PACK_LIMITS.minCutTokens) {
      // The longest start of the body that fits, with a line saying it was cut.
      const body = "record" in candidate ? candidate.record.content.body : candidate.body;
      const fits = (n: number) => cost(render(candidate, body.slice(0, n) + CUT)) <= left;
      if (fits(0)) {
        let low = 0;
        let high = body.length;
        while (low < high) {
          const mid = (low + high + 1) >> 1;
          if (fits(mid)) low = mid;
          else high = mid - 1;
        }
        // Never between the two halves of one character.
        const code = body.charCodeAt(low - 1);
        if (low > 0 && code >= 0xd800 && code <= 0xdbff) low--;
        itemText = render(candidate, body.slice(0, low) + CUT);
        tokens = cost(itemText);
        cut = true;
      }
    }
    if (tokens > left) {
      omitted.push({
        id: candidate.id,
        ...("record" in candidate ? { kind: candidate.record.kind } : {}),
        why: "over_budget",
        tokens,
        left,
      });
      continue;
    }
    used += tokens;
    items.push({
      tier: candidate.tier,
      source: "record" in candidate ? "record" : "pinned",
      id: candidate.id,
      title: candidate.title,
      why: candidate.why,
      tokens,
      text: itemText,
      cut,
      ...("record" in candidate
        ? {
            kind: candidate.record.kind,
            revision: candidate.record.revision,
            digest: candidate.record.digest,
            by: candidate.record.written.by,
          }
        : {}),
    });
  }
  // The items were costed one by one. A counter that gives the joined text more than their sum
  // gets the last items taken out again until the whole fits.
  const join = () => items.map((item) => item.text).join("\n\n");
  let packed = join();
  while (items.length > 0 && estimate(packed) > budget.tokens) {
    const last = items.pop() as PackItem;
    used -= last.tokens;
    omitted.push({
      id: last.id,
      ...(last.kind ? { kind: last.kind } : {}),
      why: "over_budget",
      tokens: last.tokens,
      left: budget.tokens - used,
    });
    packed = join();
  }

  const { position, event } = view;
  const body = {
    asOf: { position, ...(event === undefined ? {} : { event }) },
    budget: { tokens: budget.tokens, used },
    items,
    omitted: omitted.slice(0, PACK_LIMITS.omitted),
    omittedCount: omitted.length,
    text: packed,
  };
  return { ok: true, pack: { ...body, digest: sha256(canonical(body)) } };
}

export type IntentBriefing = {
  /** Other holders' live reservations that overlap the paths. */
  overlaps: PathConflict[];
  /** A few lines for the agent's prompt. Empty when nothing overlaps. */
  text: string;
};

const holderText = (holder: ContextReservationHolder) =>
  holder.kind === "run"
    ? `run ${holder.runId}${holder.branch === undefined ? "" : ` (branch ${holder.branch})`}`
    : holder.id;

/**
 * What a run should know before it touches `paths`: who else holds a reservation that overlaps
 * them now ("two other runs touch `billing/**`"). It takes no reservation.
 */
export function intentBriefing(
  view: ContextView,
  query: {
    repository: string;
    paths: readonly string[];
    now: number;
    holder?: ContextReservationHolder;
  },
): IntentBriefing {
  const overlaps = view.conflicts(query);
  if (overlaps.length === 0) return { overlaps, text: "" };
  const listed = overlaps.slice(0, 10).map((c) => {
    const theirs = [...new Set(c.paths.map((p) => p.theirs))].join(", ");
    return `- ${holderText(c.holder)} holds ${theirs} until ${c.expiresAt}`;
  });
  const more =
    overlaps.length > listed.length ? [`- and ${overlaps.length - listed.length} more`] : [];
  const who =
    overlaps.length === 1 ? "One other holder touches" : `${overlaps.length} other holders touch`;
  return {
    overlaps,
    text: [`${who} paths that overlap yours in ${query.repository}:`, ...listed, ...more].join(
      "\n",
    ),
  };
}
