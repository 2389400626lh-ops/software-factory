import { createHash } from "node:crypto";
import type { GitChange } from "@agentrail/workflow";

/** `sha256:<hex>` of bytes, or of a string's UTF-8 bytes. */
export function sha256Ref(content: Uint8Array | string): string {
  return `sha256:${createHash("sha256").update(content).digest("hex")}`;
}

/** JSON with sorted keys and no whitespace, for flat records of strings. */
function canonical(record: Readonly<Record<string, string>>): string {
  const keys = Object.keys(record).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${JSON.stringify(record[k])}`).join(",")}}`;
}

/**
 * A git change's artifact hash, as `GitChange` in the workflow contract defines it: the SHA-256
 * of the canonical JSON of `{ baseCommit, commit, repo }`. The branch is not part of it.
 */
export function gitChangeHash(change: Pick<GitChange, "repo" | "baseSha" | "headSha">): string {
  return sha256Ref(
    canonical({ baseCommit: change.baseSha, commit: change.headSha, repo: change.repo }),
  );
}

/**
 * A stable id for a question written to `.factory-out/question.json`, derived from the run,
 * stage attempt and question text. Matches `common.schema.json#/$defs/Id`.
 */
export function questionIdFor(input: {
  runId: string;
  stage: { id: string; attempt: number };
  question: string;
}): string {
  const digest = createHash("sha256")
    .update(
      JSON.stringify([input.runId, input.stage.id, input.stage.attempt, input.question.trim()]),
    )
    .digest("hex")
    .slice(0, 24);
  return `q_${digest}`;
}
