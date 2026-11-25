/**
 * Verify-only intake (docs/phase-1/plan.md, Wave 2 decisions): a pull request is matched against
 * the intake sources with `type: github.pull_request`.
 *
 * - `filter: { labels: [...], authors: [...] }`. A PR matches on **any** listed label (case does
 *   not matter, as on GitHub) **or** any author glob (`*` and `?`; logins compared without case).
 *   A source with neither list matches every PR.
 * - `filter.repos` (optional, "owner/name", case-insensitive) limits a source to those
 *   repositories. It is a precondition, not another way to match: a PR from a listed repository
 *   still needs a label or an author to match. `factory up --verify` also reads it to know which
 *   repositories to poll.
 * - Admission is per source, over the `intake.admission` defaults. `ignore_bots` defaults to true,
 *   so a source for agent PRs says `ignore_bots: false`.
 * - `requester_roles` is not checked for pull requests: verifying reads the PR and writes only a
 *   check run, and adding a label already needs triage access on GitHub. (Issue intake, in 1b,
 *   checks roles.)
 * - A source with a `when` expression or an unknown filter field is skipped, and the reason is
 *   given: fail closed rather than match on a rule this version can't read.
 *
 * The first source that matches and admits the PR wins.
 */
import type { Admission, FactoryIntakeSource, FactorySpec } from "@agentrail/contracts";
import type { Change } from "@agentrail/gates";

export const PULL_REQUEST_SOURCE = "github.pull_request";

export type IntakeMatch =
  | {
      matched: true;
      source: FactoryIntakeSource;
      /** Index in `intake.sources`. */
      index: number;
      /** Why it matched, such as `label "factory:verify"`. */
      because: string;
    }
  | {
      matched: false;
      reason: "no_matching_source" | "admission_rejected";
      detail: string;
    };

const FILTER_KEYS = new Set(["labels", "authors", "repos"]);

/** `*` matches any run of characters, `?` one; everything else is literal. */
export function loginGlob(pattern: string): RegExp {
  const body = [...pattern]
    .map((c) => (c === "*" ? ".*" : c === "?" ? "." : c.replace(/[\\^$.*+?()[\]{}|/-]/g, "\\$&")))
    .join("");
  return new RegExp(`^${body}$`, "i");
}

function strings(value: unknown): string[] | undefined {
  return Array.isArray(value) && value.every((v) => typeof v === "string") ? value : undefined;
}

type Filter =
  | { ok: true; labels: string[]; authors: string[]; repos: string[] }
  | { ok: false; why: string };

function readFilter(source: FactoryIntakeSource): Filter {
  if (source.when !== undefined)
    return { ok: false, why: "it has a `when` expression, which verify intake doesn't evaluate" };
  const filter = (source.filter ?? {}) as Record<string, unknown>;
  const unknown = Object.keys(filter).filter((k) => !FILTER_KEYS.has(k));
  if (unknown.length > 0)
    return { ok: false, why: `its filter has unknown fields (${unknown.join(", ")})` };
  const labels = filter.labels === undefined ? [] : strings(filter.labels);
  const authors = filter.authors === undefined ? [] : strings(filter.authors);
  const repos = filter.repos === undefined ? [] : strings(filter.repos);
  if (!labels || !authors || !repos)
    return {
      ok: false,
      why: "filter.labels, filter.authors and filter.repos must be lists of strings",
    };
  return { ok: true, labels, authors, repos };
}

function matchFilter(
  filter: { labels: string[]; authors: string[]; repos: string[] },
  change: Change,
) {
  const slug = change.repo.slug.toLowerCase();
  if (filter.repos.length > 0 && !filter.repos.some((r) => r.toLowerCase() === slug))
    return undefined;
  if (filter.labels.length === 0 && filter.authors.length === 0) return "a source with no filter";
  const have = new Set(change.labels.map((l) => l.toLowerCase()));
  const label = filter.labels.find((l) => have.has(l.toLowerCase()));
  if (label !== undefined) return `label ${JSON.stringify(label)}`;
  const author = filter.authors.find((a) => loginGlob(a).test(change.author.login));
  if (author !== undefined) return `author ${JSON.stringify(author)}`;
  return undefined;
}

function admit(defaults: Admission | undefined, own: Admission | undefined, change: Change) {
  const ignoreBots = own?.ignore_bots ?? defaults?.ignore_bots ?? true;
  if (ignoreBots && change.author.kind === "bot")
    return `the author ${change.author.login} is a bot and the source has ignore_bots (set ignore_bots: false for agent PRs)`;
  return undefined;
}

const name = (source: FactoryIntakeSource, index: number) =>
  source.id ? `source ${source.id}` : `source #${index + 1}`;

export function matchPullRequest(factory: FactorySpec, change: Change): IntakeMatch {
  const sources = factory.intake?.sources ?? [];
  const notes: string[] = [];
  let rejected: string | undefined;
  const candidates = sources.filter((s) => s.type === PULL_REQUEST_SOURCE).length;
  for (const [index, source] of sources.entries()) {
    if (source.type !== PULL_REQUEST_SOURCE) continue;
    const filter = readFilter(source);
    if (!filter.ok) {
      notes.push(`${name(source, index)} was skipped: ${filter.why}`);
      continue;
    }
    const because = matchFilter(filter, change);
    if (because === undefined) continue;
    const no = admit(factory.intake?.admission, source.admission, change);
    if (no !== undefined) {
      rejected ??= `${name(source, index)} matched on ${because}, but ${no}`;
      continue;
    }
    return { matched: true, source, index, because };
  }
  if (rejected !== undefined)
    return { matched: false, reason: "admission_rejected", detail: rejected };
  const what =
    candidates === 0
      ? "factory.yaml at the base revision has no github.pull_request intake source"
      : `no github.pull_request source matches labels [${change.labels.join(", ")}] or author ${change.author.login}`;
  return {
    matched: false,
    reason: "no_matching_source",
    detail: [what, ...notes].join("; "),
  };
}
