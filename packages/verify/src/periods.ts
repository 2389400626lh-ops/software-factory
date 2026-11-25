/**
 * Which run a pull request's current open period belongs to (contract.ts, VER-05 and INR-03).
 *
 * A close ends a verify-only run (`rejected`); a reopen starts a new one. The run id is
 * `verifyRunIdFor(host, repo, number, k)`, where k is the number of `reopened` events on the
 * PR's GitHub timeline. Every observer can count them, so a laptop and an Action agree.
 *
 * When the forge has no timeline for the PR (a 404: a forge or a fake without the route), the
 * count falls back to this store: the first period whose run hasn't ended. That agrees with the
 * timeline as long as this store saw every close; the caller is told, so it can say so.
 */
import type { GitHubClient } from "@agentrail/github";
import { verifyRunIdFor } from "./ids.ts";
import type { VerifyLog } from "./log.ts";
import { FINAL, runStateOf } from "./state.ts";

export type ReopenCount =
  | { ok: true; reopens: number }
  /** The forge answered 404 for the timeline. */
  | { ok: true; reopens: undefined }
  | { ok: false; error: string };

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/** Counts the `reopened` events on a pull request's issue timeline. */
export async function countReopens(
  github: GitHubClient,
  slug: string,
  number: number,
  signal: AbortSignal,
): Promise<ReopenCount> {
  const events = await github.pages(
    `repos/${slug}/issues/${number}/timeline?per_page=100`,
    (data) => {
      if (!Array.isArray(data)) throw new Error("not a list");
      return data.map((e) => (isRecord(e) && typeof e.event === "string" ? e.event : ""));
    },
    { signal },
  );
  if (events.ok) return { ok: true, reopens: events.value.filter((e) => e === "reopened").length };
  if (events.error.status === 404) return { ok: true, reopens: undefined };
  return {
    ok: false,
    error: `reading PR #${number}'s timeline (to count reopens): ${events.error.message}`,
  };
}

/** Periods this store knows of, tried in order before giving up. */
const MAX_PERIODS = 1000;

/**
 * The run of the PR's current open period by this store's own record: the first period whose run
 * is missing or hasn't ended. `latest` instead returns the last period that has a run (for a
 * resolution, which ends the period that was open).
 */
export async function localPeriod(
  log: VerifyLog,
  host: string,
  slug: string,
  number: number,
  mode: "open" | "latest" = "open",
): Promise<{ runId: string; reopens: number; exists: boolean }> {
  let last: { runId: string; reopens: number } | undefined;
  for (let k = 0; k < MAX_PERIODS; k++) {
    const runId = await verifyRunIdFor(host, slug, number, k);
    const state = runStateOf(await log.runEvents(runId));
    if (!state.created) {
      if (mode === "latest" && last) return { ...last, exists: true };
      return { runId, reopens: k, exists: false };
    }
    if (mode === "open" && (state.status === undefined || !FINAL.has(state.status)))
      return { runId, reopens: k, exists: true };
    last = { runId, reopens: k };
  }
  throw new Error(`PR #${number} has more than ${MAX_PERIODS} recorded runs`);
}
