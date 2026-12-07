/**
 * Which commits the evidence on the Decision tab covers. Gates check out the change's head (and
 * its base, for fail-to-pass) in a fresh verifier; they never see commits the base branch gained
 * afterwards. Checks that run later run on other commits: the merge queue's on the merge-group
 * commit, `verify_live`'s on the merged commit. A reviewer should see that split before approving.
 */
import type { IsolationTier } from "@agentrail/contracts";
import { shortSha as short, versionOf } from "./since-approval.ts";
import type { RunDetail } from "./types.ts";

export type LaterCheck = {
  when: "merge_queue" | "after_merge";
  text: string;
};

export type Coverage = {
  hash: string;
  version?: number;
  headSha?: string;
  base?: { ref: string; sha: string };
  verifiedAt?: number;
  isolation?: IsolationTier;
  /** One sentence: what the results cover and what they don't */
  text: string;
  /** Checks that run after approval, on other commits */
  later: LaterCheck[];
};

export function coverageOf(run: RunDetail): Coverage | undefined {
  const artifact = run.artifact;
  if (!artifact) return undefined;
  const v = versionOf(run, artifact.hash);
  const head = v.headSha;
  const base = v.base;
  const ref = base?.ref ?? "the base branch";
  const version = v.version ?? artifact.version;
  let text = `These results are for version ${version}`;
  if (head) text += `, head ${short(head)}`;
  if (base) text += `, built on ${base.ref} @ ${short(base.sha)}`;
  text += ".";
  if (base) text += ` Commits ${base.ref} gained after ${short(base.sha)} are not covered.`;
  const later: LaterCheck[] = [];
  if (run.mergeQueued)
    later.push({
      when: "merge_queue",
      text: `The merge queue runs the forge's required checks on the merge-group commit: this change on top of the latest ${ref}.`,
    });
  const live = run.stages.some((s) => s.kind === "verify_live" && s.state !== "skipped");
  if (live || run.liveWatch) {
    const gates = run.liveWatch?.gates ?? [];
    later.push({
      when: "after_merge",
      text:
        gates.length > 0
          ? `After the merge, ${gates.join(", ")} ${gates.length === 1 ? "is" : "are"} watched on the merged commit on ${ref}.`
          : `After the merge, live checks watch the merged commit on ${ref}.`,
    });
  }
  return {
    hash: artifact.hash,
    version,
    ...(head ? { headSha: head } : {}),
    ...(base ? { base } : {}),
    ...(run.verifiedAt !== undefined ? { verifiedAt: run.verifiedAt } : {}),
    ...(run.verifier ? { isolation: run.verifier.isolation } : {}),
    text,
    later,
  };
}
