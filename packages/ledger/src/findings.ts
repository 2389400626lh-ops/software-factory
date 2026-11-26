/**
 * The findings report: step 1 ("Mine") of the self-improvement loop (architecture plan §5.12).
 * Deterministic, with no model: pure functions over ledger entries. Each finding says which signal
 * tripped which threshold, with its counts and the runs behind it.
 *
 * The signals mined are the §5.12 rows the ledger holds:
 *
 * | Finding               | §5.12 signal                                                        |
 * | `repeated_failure`    | the same gate-failure fingerprint, again and again                  |
 * | `flaky_test`          | the same row: a test that fails, then passes on a rerun             |
 * | `edited_before_merge` | edits people made before merging ("merged after edits")             |
 * | `costly_outcomes`     | cost per accepted outcome, by model and by stage                    |
 * | `judge_disagreement`  | the LLM judge disagreeing with people                               |
 * | `reverted`            | reverts traced to runs                                              |
 *
 * The other rows (review comment themes, repeated questions, `resources.request` calls, context
 * packs cut off by their budget) need facts no ledger entry carries yet; `NOT_MINED` names them,
 * and the report says so.
 *
 * Order is deterministic: findings by kind (the order above), then by their count, descending,
 * then by id; the runs behind a finding by time, then run id.
 */

import type { LedgerEntry, LedgerOutcomeValue } from "@agentrail/contracts";
import { entryTime, inWindow, isAccepted } from "./insights.ts";
import { mergeEntries } from "./merge.ts";

/** The report's time window: `from` inclusive, `to` exclusive, both RFC 3339. */
export type FindingsWindow = { readonly from: string; readonly to: string };

export type FindingsThresholds = {
  /** The same (gate, fingerprint) at least `count` times within any span of `withinDays` days. */
  readonly repeatedFailure: { readonly count: number; readonly withinDays: number };
  /** The same flaky test (or a gate flagged flaky without test names) in at least `runs` runs. */
  readonly flakyTest: { readonly runs: number };
  /**
   * A task kind with at least `runs` runs accepted after edits, which are at least `percent` of
   * its accepted runs.
   */
  readonly editedBeforeMerge: { readonly runs: number; readonly percent: number };
  /**
   * A model or stage, over at least `minRuns` decided runs, whose spend per accepted run is at
   * least `usd` (or which spent at least `usd` with nothing accepted).
   */
  readonly costPerAccepted: { readonly usd: number; readonly minRuns: number };
  /** An LLM judge gate that people overruled in at least `runs` runs. */
  readonly judgeDisagreement: { readonly runs: number };
  /** A task kind in a repository with at least `runs` reverted runs. */
  readonly reverted: { readonly runs: number };
};

export type FindingsThresholdsInput = {
  readonly [K in keyof FindingsThresholds]?: Partial<FindingsThresholds[K]>;
};

/** The defaults. The repeated-failure one is §5.12's: the same fingerprint five times in seven days. */
export const DEFAULT_FINDINGS_THRESHOLDS: FindingsThresholds = {
  repeatedFailure: { count: 5, withinDays: 7 },
  flakyTest: { runs: 3 },
  editedBeforeMerge: { runs: 3, percent: 50 },
  costPerAccepted: { usd: 5, minRuns: 3 },
  judgeDisagreement: { runs: 3 },
  reverted: { runs: 1 },
};

export const FINDING_KINDS = [
  "repeated_failure",
  "flaky_test",
  "edited_before_merge",
  "costly_outcomes",
  "judge_disagreement",
  "reverted",
] as const;

export type FindingKind = (typeof FINDING_KINDS)[number];

/** The §5.12 signals no ledger entry carries yet, so the miner can't see them. */
export const NOT_MINED: readonly string[] = [
  "review comments clustering on one theme",
  "the same question asked repeatedly (awaiting_input)",
  "resources.request calls for the same skill or tool",
  "context packs cut off by their token budget",
];

/** One run behind a finding. */
export type FindingRun = {
  readonly runId: string;
  readonly entryId: string;
  /** The entry's time: when it finished, else its latest event. */
  readonly at: string;
  readonly outcome: LedgerOutcomeValue;
  /** The work item or pull request, when the entry has one. */
  readonly url?: string;
};

/** What a finding is about. Only the keys that apply to its kind are present. */
export type FindingSubject = {
  readonly gate?: string;
  readonly fingerprint?: string;
  /** For `flaky_test`: the test, or null for a gate flagged flaky without test names. */
  readonly test?: string | null;
  readonly taskKind?: string;
  readonly repo?: string;
  readonly model?: string;
  readonly stage?: string;
};

export type Finding = {
  /** Stable across reports: the kind and the subject, URI-encoded and joined by '/'. */
  readonly id: string;
  readonly kind: FindingKind;
  /** The §5.12 signal it comes from. */
  readonly signal: string;
  /** One line, for people. */
  readonly title: string;
  readonly subject: FindingSubject;
  /**
   * The finding's main number, which orders findings of one kind: the peak occurrences within the
   * span for `repeated_failure`, the runs behind it for every other kind.
   */
  readonly count: number;
  /** The threshold it tripped, in words. */
  readonly threshold: string;
  /** Other numbers behind it, by name. Null where a ratio has no denominator. */
  readonly measures: Readonly<Record<string, number | null>>;
  /** Task kinds of the runs behind it, sorted. */
  readonly taskKinds: string[];
  readonly firstSeen: string;
  readonly lastSeen: string;
  /** §5.12's typical proposal for this signal. The proposer (step 2) decides; this is a hint. */
  readonly proposal: string;
  /** Every run behind it, by time, then run id. */
  readonly runs: FindingRun[];
};

export type FindingsReport = {
  readonly window: FindingsWindow;
  /** Ledger entries in the window. */
  readonly entries: number;
  readonly thresholds: FindingsThresholds;
  readonly findings: Finding[];
  /** The §5.12 signals not mined, because the ledger doesn't hold them. */
  readonly notMined: readonly string[];
};

const DAY_MS = 86_400_000;

const SIGNAL: Readonly<Record<FindingKind, string>> = {
  repeated_failure: "the same gate-failure fingerprint, again and again",
  flaky_test: "a test that fails, then passes on a rerun",
  edited_before_merge: "edits people made before merging",
  costly_outcomes: "cost per accepted outcome, by stage and model",
  judge_disagreement: "the LLM judge disagreeing with people",
  reverted: "reverts traced to runs",
};

const PROPOSAL: Readonly<Record<FindingKind, string>> = {
  repeated_failure:
    "A Convention record or skill for that profile; a pre-check the agent should run; a `dev` work item to fix a flaky test.",
  flaky_test: "A `dev` work item to fix the flaky test.",
  edited_before_merge: "Conventions or skills that would have avoided those edits.",
  costly_outcomes: "A cheaper model or a different harness for the stage.",
  judge_disagreement: "A rubric change, or keep the judge advisory.",
  reverted: "Tighten: a new gate, or a higher risk tier for those paths.",
};

const byText = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
const round6 = (value: number): number => Math.round(value * 1e6) / 1e6;
const round2 = (value: number): number => Math.round(value * 100) / 100;
const dollars = (usd: number): string => `$${usd.toFixed(2)}`;
const plural = (n: number, one: string, many = `${one}s`): string => `${n} ${n === 1 ? one : many}`;

/** The thresholds with every field present: the defaults, overridden by `input`. */
export function findingsThresholds(input: FindingsThresholdsInput = {}): FindingsThresholds {
  const d = DEFAULT_FINDINGS_THRESHOLDS;
  return {
    repeatedFailure: { ...d.repeatedFailure, ...input.repeatedFailure },
    flakyTest: { ...d.flakyTest, ...input.flakyTest },
    editedBeforeMerge: { ...d.editedBeforeMerge, ...input.editedBeforeMerge },
    costPerAccepted: { ...d.costPerAccepted, ...input.costPerAccepted },
    judgeDisagreement: { ...d.judgeDisagreement, ...input.judgeDisagreement },
    reverted: { ...d.reverted, ...input.reverted },
  };
}

function findingId(kind: FindingKind, subject: FindingSubject): string {
  const parts = Object.values(subject).map((v) => encodeURIComponent(v === null ? "" : String(v)));
  return [kind, ...parts].join("/");
}

function runOf(entry: LedgerEntry): FindingRun {
  return {
    runId: entry.runId,
    entryId: entry.id,
    at: entryTime(entry),
    outcome: entry.outcome.value,
    ...(entry.workItem.url === undefined ? {} : { url: entry.workItem.url }),
  };
}

/** A finding's shared fields, from the entries behind it. */
function evidence(entries: readonly LedgerEntry[]): {
  taskKinds: string[];
  firstSeen: string;
  lastSeen: string;
  runs: FindingRun[];
} {
  const unique = [...new Map(entries.map((e) => [e.id, e])).values()];
  const runs = unique
    .map(runOf)
    .sort((a, b) => Date.parse(a.at) - Date.parse(b.at) || byText(a.runId, b.runId));
  return {
    taskKinds: [...new Set(unique.map((e) => e.taskKind.value))].sort(byText),
    firstSeen: runs[0]?.at ?? "",
    lastSeen: runs[runs.length - 1]?.at ?? "",
    runs,
  };
}

type Draft = Omit<
  Finding,
  "id" | "signal" | "proposal" | "taskKinds" | "firstSeen" | "lastSeen" | "runs"
>;

function finding(draft: Draft, entries: readonly LedgerEntry[]): Finding {
  const { kind, subject, ...rest } = draft;
  return {
    id: findingId(kind, subject),
    kind,
    signal: SIGNAL[kind],
    title: rest.title,
    subject,
    count: rest.count,
    threshold: rest.threshold,
    measures: rest.measures,
    ...evidence(entries),
    proposal: PROPOSAL[kind],
  };
}

/** Groups entries (or entry-carried values) under a key, keeping first-seen key order. */
function group<T>(items: Iterable<[string, T]>): Map<string, T[]> {
  const out = new Map<string, T[]>();
  for (const [key, item] of items) {
    const list = out.get(key);
    if (list) list.push(item);
    else out.set(key, [item]);
  }
  return out;
}

/**
 * The largest number of occurrences inside any span of `spanMs` (half-open: two occurrences
 * exactly `spanMs` apart are not in the same span).
 */
export function peakInSpan(
  occurrences: readonly { readonly ms: number; readonly count: number }[],
  spanMs: number,
): number {
  const sorted = [...occurrences].sort((a, b) => a.ms - b.ms);
  let peak = 0;
  let sum = 0;
  let left = 0;
  sorted.forEach((occurrence, i) => {
    sum += occurrence.count;
    for (let oldest = sorted[left]; oldest !== undefined && left <= i; oldest = sorted[left]) {
      if (oldest.ms > occurrence.ms - spanMs) break;
      sum -= oldest.count;
      left += 1;
    }
    peak = Math.max(peak, sum);
  });
  return peak;
}

function repeatedFailures(entries: readonly LedgerEntry[], t: FindingsThresholds): Finding[] {
  const { count: min, withinDays } = t.repeatedFailure;
  type Hit = { entry: LedgerEntry; gate: string; fingerprint: string; count: number };
  const hits = group<Hit>(
    entries.flatMap((entry) =>
      entry.gates.flatMap((gate) =>
        gate.fingerprints.map(({ fingerprint, count }): [string, Hit] => [
          JSON.stringify([gate.gate, fingerprint]),
          { entry, gate: gate.gate, fingerprint, count },
        ]),
      ),
    ),
  );
  const out: Finding[] = [];
  for (const list of hits.values()) {
    const first = list[0] as Hit;
    const peak = peakInSpan(
      list.map((h) => ({ ms: Date.parse(entryTime(h.entry)), count: h.count })),
      withinDays * DAY_MS,
    );
    if (peak < min) continue;
    const total = list.reduce((s, h) => s + h.count, 0);
    const runs = new Set(list.map((h) => h.entry.id)).size;
    out.push(
      finding(
        {
          kind: "repeated_failure",
          title: `Gate ${first.gate} failed with the same fingerprint ${plural(total, "time")} in ${plural(runs, "run")}`,
          subject: { gate: first.gate, fingerprint: first.fingerprint },
          count: peak,
          threshold: `${min} or more within ${plural(withinDays, "day")}`,
          measures: { occurrences: total, runs },
        },
        list.map((h) => h.entry),
      ),
    );
  }
  return out;
}

function flakyTests(entries: readonly LedgerEntry[], t: FindingsThresholds): Finding[] {
  type Hit = { entry: LedgerEntry; gate: string; test: string | null };
  const hits = group<Hit>(
    entries.flatMap((entry) =>
      entry.gates
        .filter((gate) => gate.flaky)
        .flatMap((gate) => {
          const tests: (string | null)[] =
            gate.flakyTests && gate.flakyTests.length > 0 ? gate.flakyTests : [null];
          return [...new Set(tests)].map((test): [string, Hit] => [
            JSON.stringify([gate.gate, test]),
            { entry, gate: gate.gate, test },
          ]);
        }),
    ),
  );
  const out: Finding[] = [];
  for (const list of hits.values()) {
    const first = list[0] as Hit;
    const runs = list.length;
    if (runs < t.flakyTest.runs) continue;
    out.push(
      finding(
        {
          kind: "flaky_test",
          title:
            first.test === null
              ? `Gate ${first.gate} was flaky in ${plural(runs, "run")}`
              : `Test ${first.test} was flaky in ${plural(runs, "run")}`,
          subject: { gate: first.gate, test: first.test },
          count: runs,
          threshold: `flaky in ${t.flakyTest.runs} or more runs`,
          measures: { runs },
        },
        list.map((h) => h.entry),
      ),
    );
  }
  return out;
}

function editedBeforeMerge(entries: readonly LedgerEntry[], t: FindingsThresholds): Finding[] {
  const accepted = group(
    entries
      .filter((e) => isAccepted(e.outcome.value))
      .map((e): [string, LedgerEntry] => [e.taskKind.value, e]),
  );
  const out: Finding[] = [];
  for (const [taskKind, list] of accepted) {
    const edited = list.filter((e) => e.outcome.value === "accepted_after_edits");
    const percent = (100 * edited.length) / list.length;
    if (edited.length < t.editedBeforeMerge.runs || percent < t.editedBeforeMerge.percent) continue;
    out.push(
      finding(
        {
          kind: "edited_before_merge",
          title: `${plural(edited.length, "run")} of ${list.length} accepted for ${taskKind} needed edits first`,
          subject: { taskKind },
          count: edited.length,
          threshold: `${t.editedBeforeMerge.runs} or more runs, and ${t.editedBeforeMerge.percent}% or more of those accepted`,
          measures: {
            accepted: list.length,
            acceptedAfterEdits: edited.length,
            percent: round2(percent),
            edits: edited.reduce((s, e) => s + e.outcome.edits, 0),
          },
        },
        edited,
      ),
    );
  }
  return out;
}

function costlyOutcomes(entries: readonly LedgerEntry[], t: FindingsThresholds): Finding[] {
  const { usd: limit, minRuns } = t.costPerAccepted;
  const decided = entries.filter((e) => e.outcome.value !== "pending");
  type Spend = { entry: LedgerEntry; usd: number };
  const dimensions: { key: "model" | "stage"; spends: Map<string, Spend[]> }[] = [
    {
      key: "model",
      spends: group(
        decided.flatMap((entry) =>
          entry.cost.byModel.map((m): [string, Spend] => [m.model, { entry, usd: m.usd }]),
        ),
      ),
    },
    {
      key: "stage",
      spends: group(
        decided.flatMap((entry) =>
          (entry.byStage ?? []).map((s): [string, Spend] => [s.stage, { entry, usd: s.usd }]),
        ),
      ),
    },
  ];
  const out: Finding[] = [];
  for (const { key, spends } of dimensions) {
    for (const [name, list] of spends) {
      const runs = new Set(list.map((s) => s.entry.id)).size;
      const spent = round6(list.reduce((s, x) => s + x.usd, 0));
      const accepted = new Set(
        list.filter((s) => isAccepted(s.entry.outcome.value)).map((s) => s.entry.id),
      ).size;
      const perAccepted = accepted === 0 ? null : round6(spent / accepted);
      if (runs < minRuns || (perAccepted ?? spent) < limit) continue;
      out.push(
        finding(
          {
            kind: "costly_outcomes",
            title:
              perAccepted === null
                ? `${key === "model" ? "Model" : "Stage"} ${name} spent ${dollars(spent)} on ${plural(runs, "decided run")} with none accepted`
                : `${key === "model" ? "Model" : "Stage"} ${name} spent ${dollars(perAccepted)} per accepted run`,
            subject: key === "model" ? { model: name } : { stage: name },
            count: runs,
            threshold: `${dollars(limit)} or more per accepted run (or spent with none accepted), over ${minRuns} or more decided runs`,
            measures: { runs, accepted, usd: spent, usdPerAccepted: perAccepted },
          },
          list.map((s) => s.entry),
        ),
      );
    }
  }
  return out;
}

/**
 * A person overruled the judge: it failed the change and a person accepted it, or it passed the
 * change and a person rejected it. A judge that failed a change people later reverted was right.
 */
function overruled(result: string, entry: LedgerEntry): boolean {
  if (entry.outcome.decidedBy !== "human") return false;
  if (result === "fail") return isAccepted(entry.outcome.value);
  if (result === "pass") return entry.outcome.value === "rejected";
  return false;
}

function judgeDisagreements(entries: readonly LedgerEntry[], t: FindingsThresholds): Finding[] {
  type Verdict = { entry: LedgerEntry; result: string };
  const judged = group(
    entries.flatMap((entry) =>
      entry.gates
        .filter((g) => g.kind === "llm_judge" && (g.result === "pass" || g.result === "fail"))
        .map((g): [string, Verdict] => [g.gate, { entry, result: g.result }]),
    ),
  );
  const out: Finding[] = [];
  for (const [gate, list] of judged) {
    const byPeople = list.filter((v) => v.entry.outcome.decidedBy === "human");
    const against = byPeople.filter((v) => overruled(v.result, v.entry));
    if (against.length < t.judgeDisagreement.runs) continue;
    out.push(
      finding(
        {
          kind: "judge_disagreement",
          title: `People overruled judge ${gate} in ${plural(against.length, "run")} of ${byPeople.length}`,
          subject: { gate },
          count: against.length,
          threshold: `overruled in ${t.judgeDisagreement.runs} or more runs`,
          measures: {
            decidedByPeople: byPeople.length,
            overruled: against.length,
            failedButAccepted: against.filter((v) => v.result === "fail").length,
            passedButRejected: against.filter((v) => v.result === "pass").length,
            percent: round2((100 * against.length) / byPeople.length),
          },
        },
        against.map((v) => v.entry),
      ),
    );
  }
  return out;
}

function reverts(entries: readonly LedgerEntry[], t: FindingsThresholds): Finding[] {
  const reverted = group(
    entries
      .filter((e) => e.outcome.value === "reverted")
      .map((e): [string, LedgerEntry] => [
        JSON.stringify([e.workItem.repo ?? null, e.taskKind.value]),
        e,
      ]),
  );
  const out: Finding[] = [];
  for (const list of reverted.values()) {
    const first = list[0] as LedgerEntry;
    if (list.length < t.reverted.runs) continue;
    const repo = first.workItem.repo;
    const taskKind = first.taskKind.value;
    out.push(
      finding(
        {
          kind: "reverted",
          title: `${plural(list.length, "change")} for ${taskKind}${repo === undefined ? "" : ` in ${repo}`} reverted after landing`,
          subject: { ...(repo === undefined ? {} : { repo }), taskKind },
          count: list.length,
          threshold: `${t.reverted.runs} or more reverted`,
          measures: { reverted: list.length },
        },
        list,
      ),
    );
  }
  return out;
}

/**
 * Mines the entries in `window` for the §5.12 signals and returns every finding that trips its
 * threshold. Pure and deterministic: the same entries, window and thresholds give the same report,
 * whatever order the entries come in.
 *
 * Entries that share an id are versions of one run's entry (files exported twice, concatenated,
 * or holding older versions); they are merged first, with the ledger's own rule (`mergeEntries`),
 * so each run counts once, as its winning version, and only that version's time decides the window.
 */
export function mineFindings(
  entries: readonly LedgerEntry[],
  window: FindingsWindow,
  thresholds: FindingsThresholdsInput = {},
): FindingsReport {
  const t = findingsThresholds(thresholds);
  // mergeEntries sorts by id.
  const scoped = mergeEntries(entries).filter((entry) => inWindow(entry, window));
  const findings = [
    ...repeatedFailures(scoped, t),
    ...flakyTests(scoped, t),
    ...editedBeforeMerge(scoped, t),
    ...costlyOutcomes(scoped, t),
    ...judgeDisagreements(scoped, t),
    ...reverts(scoped, t),
  ].sort(
    (a, b) =>
      FINDING_KINDS.indexOf(a.kind) - FINDING_KINDS.indexOf(b.kind) ||
      b.count - a.count ||
      byText(a.id, b.id),
  );
  return {
    window: { from: window.from, to: window.to },
    entries: scoped.length,
    thresholds: t,
    findings,
    notMined: NOT_MINED,
  };
}

/** The report as JSON, two-space indented, with a final newline. */
export function renderFindingsJson(report: FindingsReport): string {
  return `${JSON.stringify(report, null, 2)}\n`;
}

/** Inline code that survives backticks and line breaks in the text. */
function code(text: string): string {
  const flat = text.replace(/[\r\n]+/g, " ");
  const ticks = flat.match(/`+/g)?.reduce((n, run) => Math.max(n, run.length), 0) ?? 0;
  const fence = "`".repeat(ticks + 1);
  return ticks === 0 ? `${fence}${flat}${fence}` : `${fence} ${flat} ${fence}`;
}

/** An autolink that can't break out of its angle brackets. */
const link = (url: string): string => `<${url.replace(/[\s<>]/g, (c) => encodeURIComponent(c))}>`;

/** How many runs a Markdown finding lists; the JSON lists them all. */
export const MARKDOWN_RUN_LIMIT = 20;

function subjectLine(subject: FindingSubject): string {
  const parts: string[] = [];
  if (subject.gate !== undefined) parts.push(`gate ${code(subject.gate)}`);
  if (subject.fingerprint !== undefined) parts.push(`fingerprint ${code(subject.fingerprint)}`);
  if (subject.test !== undefined)
    parts.push(subject.test === null ? "no test named" : `test ${code(subject.test)}`);
  if (subject.repo !== undefined) parts.push(`repository ${code(subject.repo)}`);
  if (subject.taskKind !== undefined) parts.push(`task kind ${code(subject.taskKind)}`);
  if (subject.model !== undefined) parts.push(`model ${code(subject.model)}`);
  if (subject.stage !== undefined) parts.push(`stage ${code(subject.stage)}`);
  return parts.join(", ");
}

const measureText = (value: number | null): string => (value === null ? "none" : String(value));

/**
 * The report as Markdown. With no findings it is one line; otherwise a heading, one section per
 * finding with the runs behind it, and a note on the signals not mined.
 */
export function renderFindingsMarkdown(report: FindingsReport): string {
  const { from, to } = report.window;
  const span = `from ${from} to ${to}`;
  if (report.findings.length === 0) {
    return report.entries === 0
      ? `No findings: the ledger has no entries ${span}.\n`
      : `No findings in ${plural(report.entries, "ledger entry", "ledger entries")} ${span}.\n`;
  }
  const lines: string[] = [
    `# Findings ${span}`,
    "",
    `${plural(report.findings.length, "finding")} in ${plural(report.entries, "ledger entry", "ledger entries")} (the window includes ${from} and excludes ${to}).`,
  ];
  report.findings.forEach((f, i) => {
    lines.push("", `## ${i + 1}. ${f.title}`, "");
    lines.push(`- **Kind:** ${code(f.kind)} (${f.signal})`);
    lines.push(`- **Subject:** ${subjectLine(f.subject)}`);
    lines.push(`- **Count:** ${f.count} (threshold: ${f.threshold})`);
    const measures = Object.entries(f.measures)
      .map(([name, value]) => `${name} ${measureText(value)}`)
      .join(", ");
    lines.push(`- **Measures:** ${measures}`);
    lines.push(`- **Task kinds:** ${f.taskKinds.map(code).join(", ")}`);
    lines.push(`- **Seen:** ${f.firstSeen} to ${f.lastSeen}`);
    lines.push(`- **Typical proposal:** ${f.proposal}`);
    lines.push(`- **Runs (${f.runs.length}):**`);
    for (const r of f.runs.slice(0, MARKDOWN_RUN_LIMIT)) {
      lines.push(
        `  - ${code(r.runId)} ${r.outcome}, ${r.at}${r.url === undefined ? "" : `, ${link(r.url)}`}`,
      );
    }
    if (f.runs.length > MARKDOWN_RUN_LIMIT)
      lines.push(
        `  - and ${f.runs.length - MARKDOWN_RUN_LIMIT} more (the JSON report lists them all)`,
      );
  });
  lines.push(
    "",
    "---",
    "",
    `Not mined, because the ledger doesn't hold them yet: ${report.notMined.join("; ")}.`,
  );
  return `${lines.join("\n")}\n`;
}
