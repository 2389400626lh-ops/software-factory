/**
 * The evidence card for one verification: the gate pass's rows, bound to the exact artifact
 * version (the PR at one head SHA), validated against `evidence-card.schema.json`.
 *
 * `evidenceHash` follows the server's projection rule (sha256 of the canonical JSON of
 * `{ artifactHash, rows }`), so the check run and the web app name the same card.
 */
import {
  type EvidenceCard,
  type FileChange,
  type IsolationTier,
  validate,
} from "@agentrail/contracts";
import { type Change, digestOf, type GatePassSummary } from "@agentrail/gates";
import { gitPointer } from "@agentrail/github";

export type CardInput = {
  runId: string;
  workItem: { id: string; title: string; externalId: string; url: string; sourceType: string };
  workflow: { name: string; version: number };
  change: Change & { pullRequest: NonNullable<Change["pullRequest"]> };
  summary: GatePassSummary;
  /** Which artifact version of the run this is, from 1. */
  version: number;
  isolation?: IsolationTier;
  /** Paths the protected-paths gate flagged, if any. */
  protectedPaths?: ReadonlySet<string>;
};

export type CardResult = { ok: true; card: EvidenceCard } | { ok: false; error: string };

const STATUS: Record<Change["files"][number]["status"], NonNullable<FileChange["status"]>> = {
  added: "added",
  modified: "modified",
  removed: "deleted",
  renamed: "renamed",
};

export async function buildEvidenceCard(input: CardInput): Promise<CardResult> {
  const { change, summary } = input;
  const pointer = gitPointer(change);
  const files: FileChange[] = change.files.map((f) => ({
    path: f.path,
    added: f.added,
    removed: f.removed,
    status: STATUS[f.status],
    ...(input.protectedPaths?.has(f.path) ? { protected: true } : {}),
  }));
  const card: EvidenceCard = {
    runId: input.runId,
    workItem: {
      id: input.workItem.id,
      title: input.workItem.title,
      externalId: input.workItem.externalId,
      url: input.workItem.url,
      sourceType: input.workItem.sourceType,
      domain: "software",
    },
    workflow: input.workflow,
    approving: [
      {
        name: "change",
        type: "git/pull_request",
        hash: change.artifactHash,
        version: input.version,
        label: `PR #${change.pullRequest.number}`,
        url: change.pullRequest.url,
        git: {
          repo: pointer.repo,
          commit: pointer.commit,
          baseRef: pointer.baseRef,
          baseCommit: pointer.baseCommit,
          pullRequest: pointer.pullRequest,
        },
      },
    ],
    evidenceHash: await digestOf({ artifactHash: change.artifactHash, rows: summary.rows }),
    verifiedAt: summary.completedAt,
    ...(input.isolation ? { verifier: { isolation: input.isolation } } : {}),
    gates: summary.rows,
    gateSummary: summary.gateSummary,
    claims: [],
    files,
    diffStat: {
      files: change.files.length,
      added: change.files.reduce((n, f) => n + f.added, 0),
      removed: change.files.reduce((n, f) => n + f.removed, 0),
    },
    cost: { usd: summary.costUsd },
    time: { activeMs: summary.durationMs, wallMs: summary.durationMs },
  };
  const checked = validate("EvidenceCard", card);
  if (!checked.ok) {
    const first = checked.errors[0];
    return {
      ok: false,
      error: `the evidence card does not match its schema: ${first?.pointer || "/"} ${first?.message ?? ""}`,
    };
  }
  return { ok: true, card };
}
