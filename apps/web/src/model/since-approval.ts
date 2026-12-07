/**
 * "Changed since you approved": what a reviewer needs before deciding again on a change that
 * replaced the version they approved (§5.5).
 *
 * - Which version was approved and which one is current, by head and base commit.
 * - Why the version changed: new commits on the same base, or a rebuild on a base that moved.
 * - Which files differ. API v0 carries line counts, not diff bodies, so equal counts are reported
 *   as equal counts, never as "unchanged". Only an equal `git patch-id` (or equal diff bodies,
 *   in the fixtures) proves the code change is the same.
 * - Which checks ran again on the current version, next to their result on the approved one.
 *
 * Pure: the Decision tab calls `sinceApproval` with the run and the viewer.
 */
import { bindingOf, currentEvidence, latestDecisions } from "./approval.ts";
import type {
  ApprovalInvalidation,
  ArtifactVersion,
  Enforcement,
  EvidenceLink,
  FileChange,
  GateResult,
  RunDetail,
} from "./types.ts";

/** How the current version relates to the approved one. */
export type VersionChange =
  /** Same base commit, new head: someone changed the code */
  | "new_commits"
  /** The base moved and the change was rebuilt on it; its patch differs */
  | "rebuilt_on_new_base"
  /** The base moved; the patch-id is unchanged, yet the approval didn't carry over */
  | "rebased_same_patch"
  /** The commits aren't known for both versions */
  | "unknown";

export type FileDelta = {
  path: string;
  /**
   * `changed`: the file's diff (or its line counts) differs between the versions. `same`: equal
   * diff bodies. `same_counts`: equal line counts, which doesn't prove equal content. `added`: in
   * the change only now. `dropped`: no longer in the change.
   */
  change: "changed" | "same" | "same_counts" | "added" | "dropped";
  before?: { added: number; removed: number };
  after?: { added: number; removed: number };
  protected?: boolean;
};

/** One check on the current version, next to its result on the approved one. */
export type Recheck = {
  gate: string;
  enforcement: Enforcement;
  /** Result on the approved version; absent when the gate didn't run there */
  before?: GateResult;
  after: GateResult;
  /**
   * How the current result came about. `ran_again`: a fresh result for this version. `reused`:
   * a cached result from an identical earlier pass. `new_gate`: no result on the approved
   * version. `missing`: ran on the approved version, no row on this one.
   */
  how: "ran_again" | "reused" | "waiting" | "not_run" | "waived" | "new_gate" | "missing";
  summary: string;
  evidence?: EvidenceLink[];
};

export type SinceApproval = {
  /** The version the approval was made on */
  from: ArtifactVersion;
  /** The version under decision now */
  to: ArtifactVersion;
  /** People whose approval of `from` no longer counts */
  approverIds: string[];
  /** The viewer is one of them */
  mine: boolean;
  change: VersionChange;
  /** Why the version changed, in one or two sentences built from the commits */
  why: string;
  /** Extra context the data carries (the fixtures' description of the change) */
  note?: string;
  /** Both versions have the same `git patch-id`: the code change is identical */
  samePatch: boolean;
  /** Per-file comparison; absent when either version's file list is unknown */
  files?: FileDelta[];
  /** Files changed, added or dropped between the versions */
  differing: number;
  /** A diff between the versions, when the data carries one (fixtures; API v0 has no bodies) */
  diff?: string;
  /** A git command that shows the difference between the two versions exactly */
  command?: string;
  /** A forge page comparing the two heads */
  compareUrl?: string;
  /** The compare page also shows the commits the base gained in between */
  compareIncludesBase: boolean;
  checks: Recheck[];
};

/** A git commit in its usual 7-character form. */
export const shortSha = (sha: string) => sha.slice(0, 7);
const short = shortSha;

/** The version with this hash, from the run's versions or, for the current one, its artifact. */
export function versionOf(run: RunDetail, hash: string): ArtifactVersion {
  const known = run.versions?.find((v) => v.hash === hash);
  const a = run.artifact;
  if (a?.hash !== hash) return known ?? { hash };
  const fromArtifact: ArtifactVersion = {
    hash,
    version: a.version,
    files: run.files,
    ...(a.pr ? { headSha: a.pr.headSha } : {}),
    ...(a.pr?.url ? { prUrl: a.pr.url } : {}),
    ...(a.base ? { base: a.base } : {}),
    ...(a.patchId ? { patchId: a.patchId } : {}),
    ...(a.repo ? { repo: a.repo } : {}),
    ...(run.diffStat ? { diffStat: run.diffStat } : {}),
  };
  // The artifact is what the run shows now; a recorded version fills in what it lacks
  return { ...known, ...fromArtifact, files: known?.files ?? run.files };
}

export function classify(from: ArtifactVersion, to: ArtifactVersion): VersionChange {
  if (!from.base?.sha || !to.base?.sha) return "unknown";
  if (from.base.sha === to.base.sha) return from.headSha && to.headSha ? "new_commits" : "unknown";
  return samePatchId(from, to) ? "rebased_same_patch" : "rebuilt_on_new_base";
}

const samePatchId = (a: ArtifactVersion, b: ArtifactVersion) =>
  a.patchId !== undefined && a.patchId === b.patchId;

function explain(
  change: VersionChange,
  from: ArtifactVersion,
  to: ArtifactVersion,
  cause: ApprovalInvalidation["cause"] | undefined,
): string {
  const ref = to.base?.ref ?? from.base?.ref ?? "The base";
  const moved =
    from.base && to.base
      ? `${ref} moved from ${short(from.base.sha)} to ${short(to.base.sha)}`
      : `${ref} moved`;
  switch (change) {
    case "rebuilt_on_new_base":
      return from.patchId && to.patchId
        ? `${moved}, and the change was rebuilt on it. Its patch differs from the approved one, so look at what changed while it was rebuilt.`
        : `${moved}, and the change was rebuilt on it.`;
    case "rebased_same_patch":
      return `${moved}. The patch is the same (equal patch-id), but the approval didn't carry over, so it needs a new decision.`;
    case "new_commits":
      return `New commits on the same base (${ref} @ ${short(to.base?.sha ?? "")}).`;
    case "unknown":
      return cause === "base_changed"
        ? "The base branch moved after the approval."
        : "A new version replaced the approved one.";
  }
}

/** Per-file comparison of two versions' file lists. */
export function compareFiles(
  before: readonly FileChange[],
  after: readonly FileChange[],
): FileDelta[] {
  const old = new Map(before.map((f) => [f.path, f]));
  const out: FileDelta[] = [];
  for (const f of after) {
    const b = old.get(f.path);
    const delta: FileDelta = {
      path: f.path,
      change: "added",
      after: { added: f.added, removed: f.removed },
      ...(f.protected ? { protected: true } : {}),
    };
    if (b) {
      delta.before = { added: b.added, removed: b.removed };
      if (b.diff !== undefined && f.diff !== undefined)
        delta.change = b.diff === f.diff ? "same" : "changed";
      else
        delta.change =
          b.added === f.added && b.removed === f.removed && b.status === f.status
            ? "same_counts"
            : "changed";
    }
    out.push(delta);
  }
  for (const b of before)
    if (!after.some((f) => f.path === b.path))
      out.push({
        path: b.path,
        change: "dropped",
        before: { added: b.added, removed: b.removed },
        ...(b.protected ? { protected: true } : {}),
      });
  const rank = { changed: 0, added: 1, dropped: 2, same_counts: 3, same: 4 } as const;
  return out
    .map((d, i) => ({ d, i }))
    .sort((x, y) => rank[x.d.change] - rank[y.d.change] || x.i - y.i)
    .map((x) => x.d);
}

/** Every check on `to`, with its result on `from`; then checks that ran on `from` only. */
export function rechecks(run: RunDetail, fromHash: string, toHash: string): Recheck[] {
  const before = new Map(currentEvidence(run.evidence, fromHash).map((e) => [e.gate, e]));
  const now = currentEvidence(run.evidence, toHash);
  const out: Recheck[] = now.map((e) => {
    const b = before.get(e.gate);
    const how: Recheck["how"] =
      e.result === "pending" || e.result === "running"
        ? "waiting"
        : e.result === "not_run"
          ? "not_run"
          : e.result === "waived"
            ? "waived"
            : e.cached
              ? "reused"
              : b === undefined
                ? "new_gate"
                : "ran_again";
    return {
      gate: e.gate,
      enforcement: e.enforcement,
      ...(b ? { before: b.result } : {}),
      after: e.result,
      how,
      summary: e.summary,
      ...(e.evidence?.length ? { evidence: e.evidence } : {}),
    };
  });
  for (const [gate, b] of before)
    if (!now.some((e) => e.gate === gate))
      out.push({
        gate,
        enforcement: b.enforcement,
        before: b.result,
        after: "not_run",
        how: "missing",
        summary: "No result on this version",
      });
  return out;
}

/** A GitHub page comparing two commits directly, from the pull request's URL. */
export function compareUrlOf(
  prUrl: string | undefined,
  fromHead: string,
  toHead: string,
): string | undefined {
  const m = prUrl ? /^https:\/\/github\.com\/([^/\s]+)\/([^/\s]+)\/pull\/\d+/.exec(prUrl) : null;
  return m ? `https://github.com/${m[1]}/${m[2]}/compare/${fromHead}..${toHead}` : undefined;
}

/** The git command that shows exactly what changed between the two versions. */
export function commandOf(from: ArtifactVersion, to: ArtifactVersion): string | undefined {
  if (!from.headSha || !to.headSha) return undefined;
  if (from.base?.sha && to.base?.sha && from.base.sha !== to.base.sha)
    return `git range-diff ${from.base.sha}..${from.headSha} ${to.base.sha}..${to.headSha}`;
  return `git diff ${from.headSha} ${to.headSha}`;
}

/**
 * The approved version the viewer should compare against: their own stale approval when they have
 * one, else the most recent stale approval by anyone. Undefined when no approval went stale.
 */
export function sinceApproval(run: RunDetail, viewerId: string): SinceApproval | undefined {
  const artifact = run.artifact;
  if (!artifact) return undefined;
  const stale = latestDecisions(run.approvals)
    .filter((a) => a.decision === "approve" && bindingOf(a, artifact) === "stale")
    .sort((a, b) => b.at - a.at);
  const anchor = stale.find((a) => a.approverId === viewerId) ?? stale[0];
  if (!anchor) return undefined;
  const from = versionOf(run, anchor.artifactHash);
  const to = versionOf(run, artifact.hash);
  const change = classify(from, to);
  const cause = run.invalidations?.findLast(
    (i) => i.fromHash === from.hash && i.toHash === to.hash,
  )?.cause;
  const samePatch = samePatchId(from, to);
  const files = from.files && to.files ? compareFiles(from.files, to.files) : undefined;
  const given =
    run.interdiff?.fromHash === from.hash && run.interdiff.toHash === to.hash
      ? run.interdiff
      : undefined;
  const out: SinceApproval = {
    from,
    to,
    approverIds: stale.filter((a) => a.artifactHash === from.hash).map((a) => a.approverId),
    mine: anchor.approverId === viewerId,
    change,
    why: explain(change, from, to, cause),
    samePatch,
    differing: files?.filter((f) => f.change !== "same" && f.change !== "same_counts").length ?? 0,
    compareIncludesBase: change === "rebuilt_on_new_base" || change === "rebased_same_patch",
    checks: rechecks(run, from.hash, to.hash),
  };
  if (files) out.files = files;
  if (given?.why) out.note = given.why;
  if (given?.diff) out.diff = given.diff;
  const command = commandOf(from, to);
  if (command) out.command = command;
  if (from.headSha && to.headSha) {
    const url = compareUrlOf(to.prUrl ?? from.prUrl, from.headSha, to.headSha);
    if (url) out.compareUrl = url;
  }
  return out;
}
