import { setTimeout as delay } from "node:timers/promises";
import type { GateContext, GateEvaluator, GateOutcome } from "@agentrail/gates";
import {
  array,
  count,
  failure,
  type GitHubClient,
  object,
  type RequestOptions,
  type Result,
  repoPath,
  string,
} from "./client.ts";

type Requirement = { name: string; appId: number | null };
function protection(data: unknown): Requirement[] {
  const v = object(data);
  const checks = array(v.checks ?? []).map((raw) => {
    const c = object(raw);
    return {
      name: string(c.context),
      appId: c.app_id == null || c.app_id === -1 ? null : count(c.app_id),
    };
  });
  for (const name of array(v.contexts).map(string))
    if (!checks.some((c) => c.name === name)) checks.push({ name, appId: null });
  return checks;
}
type Observation = { name: string; appId: number | null; state: "green" | "pending" | "red" };
function checkRun(value: unknown): Observation {
  const c = object(value);
  // Branch protection treats success, neutral and skipped as passing; so do we.
  const passing =
    c.conclusion === "success" || c.conclusion === "neutral" || c.conclusion === "skipped";
  const state = c.status === "completed" ? (passing ? "green" : "red") : "pending";
  return { name: string(c.name), appId: c.app == null ? null : count(object(c.app).id), state };
}
async function observations(
  client: GitHubClient,
  path: string,
  opts: RequestOptions,
): Promise<Result<Observation[]>> {
  let expectedRuns = 0;
  const runs = await client.pages(
    `${path}/check-runs?filter=latest&per_page=100`,
    (v) => {
      const page = object(v);
      expectedRuns = count(page.total_count);
      return array(page.check_runs).map(checkRun);
    },
    opts,
  );
  if (!runs.ok) return runs;
  if (runs.value.length !== expectedRuns) return failure("Incomplete check run list");
  const statuses = await client.pages(
    `${path}/statuses?per_page=100`,
    (v) =>
      array(v).map((s) => {
        const row = object(s);
        return { name: string(row.context), state: string(row.state) };
      }),
    opts,
  );
  if (!statuses.ok) return statuses;
  const seen = new Set<string>();
  for (const s of statuses.value) {
    // /statuses returns newest first. Older attempts for this context are superseded.
    if (seen.has(s.name)) continue;
    seen.add(s.name);
    runs.value.push({
      name: s.name,
      appId: null,
      state: s.state === "success" ? "green" : s.state === "pending" ? "pending" : "red",
    });
  }
  return runs;
}
export function githubGateEvaluator(client: GitHubClient, pollMs = 5000): GateEvaluator {
  async function evaluate({ gate, change, signal: parent }: GateContext): Promise<GateOutcome> {
    const signal = AbortSignal.any([parent, AbortSignal.timeout(gate.timeoutMs)]);
    const expired: GateOutcome = {
      result: "fail",
      summary: "External check wait timed out or was canceled",
    };
    try {
      const { spec } = gate,
        root = repoPath(change.repo.slug);
      const external = spec.kind === "external_check";
      let checks: Requirement[];
      if (external && "name" in spec) checks = [{ name: spec.name, appId: null }];
      else if ("checks" in spec && spec.checks)
        checks = spec.checks.map((name) => ({ name, appId: null }));
      else if (spec.kind === "builtin.required_checks") {
        const r = await client.request(
          root +
            "/branches/" +
            encodeURIComponent(change.base.ref) +
            "/protection/required_status_checks",
          protection,
          { signal },
        );
        if (!r.ok) {
          if (signal.aborted) return expired;
          // An unprotected branch is a configuration fact, not a broken gate: fail, don't retry.
          if (r.error.status === 404)
            return {
              result: "fail",
              summary: `${change.base.ref} has no required status checks; list them in the gate's checks`,
            };
          return { result: "error", summary: r.error.message };
        }
        checks = r.value.filter((c) => c.name !== "Factory gates");
      } else return { result: "error", summary: "Unsupported GitHub gate" };
      if (!checks.length) return { result: "fail", summary: "No required checks configured" };
      const opts = { signal, pageCache: new Map() };
      let previous: string | undefined;
      let interval = pollMs;
      while (!signal.aborted) {
        const r = await observations(client, `${root}/commits/${change.head.sha}`, opts);
        if (!r.ok) return signal.aborted ? expired : { result: "error", summary: r.error.message };
        let waiting = false;
        for (const check of checks) {
          const found = r.value.filter(
            (o) => o.name === check.name && (check.appId === null || o.appId === check.appId),
          );
          if (found.some((o) => o.state === "red"))
            return { result: "fail", summary: `Check did not pass: ${check.name}` };
          if (!found.length || found.some((o) => o.state === "pending")) waiting = true;
        }
        if (!waiting)
          return { result: "pass", summary: `${checks.map((c) => c.name).join(", ")} passed` };
        const snapshot = JSON.stringify(r.value);
        interval = previous === snapshot ? Math.min(interval * 2, 60_000) : pollMs;
        previous = snapshot;
        await delay(interval, undefined, { signal });
      }
      return expired;
    } catch {
      return signal.aborted
        ? expired
        : { result: "error", summary: "Could not evaluate GitHub checks" };
    }
  }
  return { kinds: ["builtin.required_checks", "external_check"], tier: "external", evaluate };
}
