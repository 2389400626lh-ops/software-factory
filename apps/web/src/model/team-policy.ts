/**
 * The team policy (ADR-0019 §1–§2) as the Team policy screen shows and edits it: read by everyone,
 * changed by admins (`team_policy.manage`), each change naming the version the admin read
 * (`expect`). A change made on a version someone else replaced is refused `stale_policy`: nothing
 * is saved, the editor keeps the admin's text, shows the version that is current now, and saves
 * over it only when asked again, naming that version.
 *
 * The server checks the policy against its schema (422 `invalid_policy` with each problem); here
 * the text is only read as JSON with the document's kind, so a typo is caught before a request.
 *
 * Pure: no I/O, no React.
 */
import type { NodeView, TeamPolicy, TeamPolicyResponse } from "@agentrail/contracts";
import { isReplica, may, replicaText, type Viewer } from "./access.ts";

/** Admins edit it, on the coordinator: a replica takes no action (ADR-0013). */
export const mayEditPolicy = (viewer: Viewer, node: NodeView | undefined): boolean =>
  viewer.mode === "team" && !isReplica(node) && may(viewer, "team_policy.manage");

export function whyNotEditPolicy(viewer: Viewer, node: NodeView | undefined): string {
  if (isReplica(node)) return replicaText(node);
  if (viewer.mode !== "team") return "Solo mode has no team policy";
  return "Only admins change the team policy. Everyone may read it: it is what every run here is held to.";
}

export type PolicySection = { title: string; lines: string[] };

const list = (xs: readonly string[] | undefined) => (xs && xs.length > 0 ? xs.join(", ") : "");
const ENFORCEMENT: Record<string, string> = {
  shadow: "shadow",
  advisory: "advisory",
  soft_mandatory: "soft mandatory",
  hard_mandatory: "hard mandatory",
};

/** The policy in plain sentences, one section per part; a part the policy doesn't set is left out. */
export function policySections(policy: TeamPolicy | undefined): PolicySection[] {
  const spec = policy?.spec;
  if (!spec) return [];
  const out: PolicySection[] = [];
  const gates = spec.floors?.gates ?? [];
  const approvals = spec.floors?.approvals;
  const never = spec.floors?.never_auto;
  const floors: string[] = [
    ...gates.map(
      (g) =>
        `Every ${g.kind} gate is at least ${ENFORCEMENT[g.enforcement] ?? g.enforcement}${g.required ? ", and one must check every change that is applied" : ""}`,
    ),
  ];
  if (approvals?.exclude?.length)
    floors.push(
      `Approvals always exclude: ${list(approvals.exclude.map((e) => e.replace(/_/g, " ")))}`,
    );
  if (approvals?.min_count !== undefined)
    floors.push(
      `At least ${approvals.min_count} ${approvals.min_count === 1 ? "approval" : "approvals"} per approval policy`,
    );
  if (approvals?.before_effectors?.length)
    floors.push(`A person approves before: ${list(approvals.before_effectors)}`);
  if (floors.length > 0) out.push({ title: "Floors", lines: floors });
  const neverLines: string[] = [];
  if (never?.tiers?.length) neverLines.push(`Risk tiers: ${list(never.tiers)}`);
  if (never?.classes?.length) neverLines.push(`Kinds of task: ${list(never.classes)}`);
  if (never?.paths?.length) neverLines.push(`Changes touching: ${list(never.paths)}`);
  if (neverLines.length > 0) out.push({ title: "Never approved automatically", lines: neverLines });
  const allow = spec.allow;
  const allowLines: string[] = [];
  if (allow?.harnesses?.length) allowLines.push(`Harnesses: ${list(allow.harnesses)}`);
  if (allow?.providers?.length) allowLines.push(`Providers: ${list(allow.providers)}`);
  if (allow?.models?.length) allowLines.push(`Models: ${list(allow.models)}`);
  if (allow?.profiles?.length) allowLines.push(`Task profiles: ${list(allow.profiles)}`);
  if (allowLines.length > 0) out.push({ title: "Only these are allowed", lines: allowLines });
  const b = spec.budgets;
  const budgetLines: string[] = [];
  if (b?.daily) budgetLines.push(`$${b.daily.max_cost_usd.toFixed(2)} a day, across every run`);
  if (b?.monthly)
    budgetLines.push(`$${b.monthly.max_cost_usd.toFixed(2)} a month, across every run`);
  if (budgetLines.length > 0) out.push({ title: "Team budget", lines: budgetLines });
  return out;
}

/** The policy as the editor shows it: JSON, two spaces. */
export const policyText = (policy: TeamPolicy | undefined): string =>
  JSON.stringify(
    policy ?? { apiVersion: "factory/v1beta1", kind: "TeamPolicy", spec: {} },
    null,
    2,
  );

export type ParsedPolicy = { ok: true; policy: TeamPolicy } | { ok: false; error: string };

/** The editor's text as a policy document, or why it isn't one. The server checks the rest. */
export function parsePolicy(text: string): ParsedPolicy {
  let v: unknown;
  try {
    v = JSON.parse(text);
  } catch (e) {
    return { ok: false, error: `Not JSON: ${e instanceof Error ? e.message : String(e)}` };
  }
  if (typeof v !== "object" || v === null || Array.isArray(v))
    return { ok: false, error: "A team policy is a JSON object" };
  const doc = v as Record<string, unknown>;
  if (doc.kind !== "TeamPolicy") return { ok: false, error: 'Its "kind" must be "TeamPolicy"' };
  if (doc.apiVersion !== "factory/v1beta1")
    return { ok: false, error: 'Its "apiVersion" must be "factory/v1beta1"' };
  if (typeof doc.spec !== "object" || doc.spec === null || Array.isArray(doc.spec))
    return { ok: false, error: 'It needs a "spec" object (an empty one sets nothing)' };
  return { ok: true, policy: doc as TeamPolicy };
}

/** Which version a save names (`expect`), and whether it overwrites a newer one. */
export type PolicyGate =
  | { state: "ready"; expect: number }
  /** The last save was stale: the current version is shown; saving again overwrites it */
  | { state: "over"; expect: number; current: TeamPolicyResponse };

/** After `stale_policy`: the next save names the version that is current now. */
export const afterStale = (current: TeamPolicyResponse): PolicyGate => ({
  state: "over",
  expect: current.version,
  current,
});

export function staleText(current: TeamPolicyResponse, name?: string): string {
  const by = current.setBy ? ` by ${name ?? current.setBy.displayName ?? current.setBy.id}` : "";
  return `Not saved: someone set version ${current.version}${by} since you opened the policy. Your text is kept below it. Read version ${current.version}, then save again to replace it.`;
}

/** "Version 4, set by Avery Lin" or "No policy set yet". */
export function versionLine(p: Pick<TeamPolicyResponse, "version" | "setBy">): string {
  if (p.version === 0) return "No policy set yet: no floors, no allow lists, no team budget";
  return `Version ${p.version}${p.setBy ? `, set by ${p.setBy.displayName ?? p.setBy.id}` : ""}`;
}

/** What the editor shows after a save: the version its next save names, and why it didn't save. */
export type PolicySaveState = {
  gate: PolicyGate;
  /** The refusal in words; undefined after a save */
  error?: string;
  /** What the schema refused (`invalid_policy`), each at its place */
  problems: { pointer: string; message: string }[];
};

/**
 * The editor after a save's answer. Saved: the next save names the new version. `stale_policy`:
 * nothing saved; the next save names the version that is current now, and only once pressed again.
 * `invalid_policy`: nothing saved; the same version, with each problem. Anything else: as it was.
 */
export function afterSave(
  gate: PolicyGate,
  write:
    | { ok: true; value: Pick<TeamPolicyResponse, "version"> }
    | {
        ok: false;
        error: string;
        stale?: TeamPolicyResponse;
        problems?: { pointer: string; message: string }[];
      },
): PolicySaveState {
  if (write.ok) return { gate: { state: "ready", expect: write.value.version }, problems: [] };
  if (write.stale)
    return { gate: afterStale(write.stale), error: staleText(write.stale), problems: [] };
  return { gate, error: write.error, problems: write.problems ?? [] };
}
