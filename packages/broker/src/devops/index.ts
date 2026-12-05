import { createHash, randomUUID } from "node:crypto";
import { existsSync, readFileSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { missing, writePrivateFile } from "../files.ts";

type Stage = { id: string; attempt: number; branch?: string; iteration?: number };
type Hashes = { planHash: string; binaryHash: string; jsonHash: string };
export type ApplyIntent = Hashes & {
  runId: string;
  stage: Stage;
  window: Stage;
  overrideId?: string;
};
type Target = {
  account: string;
  workspace: string;
  base: string;
  state: string;
  providerLock: string;
  moduleLock: string;
};
type Scope = { runId: string; stage: Stage; planHash: string; effect: string };
type Override = Scope & {
  id: string;
  actor: string;
  role: string;
  actorKind: string;
  calendar: string;
  incident: string;
  reason: string;
  calendarVersion: string;
  recordedAt: number;
  expiresAt: number;
};
type Human = { id: string; roles: string[] };

/** Coordinator and sandbox observations only. Approval entries are current authenticated
 * affirmative decisions for this run/stage. The plan is loaded by its artifact digest.
 * Channel identity belongs to the authenticated caller, never the request body. */
export type ApplyEvidence = {
  channel: string;
  runId: string;
  stage: Stage;
  plan: Hashes & Target;
  live: Target & Pick<Hashes, "binaryHash" | "jsonHash">;
  /** Successful mandatory verifier receipts selected under the current team policy. */
  gates: (Hashes & { name: string })[];
  requester: string;
  contributors: string[];
  people: Record<string, Human>;
  approvals: (Hashes & { actor: string })[];
  touchesIam: boolean;
  scope: Scope;
  calendar: { name: string; version: string; observedAt: number; inWindow: boolean };
  /** Authenticated window override fact from the authority journal for this effect. */
  override?: Override;
  overrideRole: string;
  providerApis: string[];
  sandbox: { defaultDeny: boolean; transport: string; hosts: string[] };
};
export type ApplyGrantScope = {
  grantId: string;
  account: string;
  workspace: string;
  hosts: string[];
  transport: "https:443";
  expiresAt: number;
  binaryHash: string;
};
export type ApplyGrantResult =
  | { ok: true; grantId: string }
  | { ok: false; error: "denied" | "outcome_unknown" };
export type ApplyGrantOptions<Credential> = {
  directory: string;
  now(): number;
  /** Fresh snapshot for this authenticated effector, including enforced sandbox egress and
   * the target's administrator-owned provider API inventory. Calendar time is milliseconds UTC. */
  observe(intent: ApplyIntent, now: number): ApplyEvidence | undefined;
  /** Issue a provider-enforced single-target, apply-only credential with this exact deadline. */
  issue(scope: ApplyGrantScope): Promise<Credential>;
  revoke(grantId: string): Promise<void>;
  /** Read-only provider reconciliation. Only positive proof of this submission may close it. */
  confirmed?(grantId: string, intent: ApplyIntent): Promise<boolean>;
};
const hash = (s: string) => typeof s === "string" && /^sha256:[a-f0-9]{64}$/.test(s);
const sameStage = (a: Stage, b: Stage) =>
  a.id === b.id && a.attempt === b.attempt && a.branch === b.branch && a.iteration === b.iteration;
const sameHashes = (a: Hashes, b: Hashes) =>
  a.planHash === b.planHash && a.binaryHash === b.binaryHash && a.jsonHash === b.jsonHash;

function authorize(q: ApplyIntent, e: ApplyEvidence, now: number) {
  if (
    e.channel !== "terraform.apply" ||
    q.stage.id !== "apply" ||
    e.runId !== q.runId ||
    !q.runId ||
    !sameStage(q.stage, e.stage) ||
    !sameHashes(q, e.plan)
  )
    return false;
  if (![q.binaryHash, q.jsonHash, q.planHash, e.plan.providerLock, e.plan.moduleLock].every(hash))
    return false;
  for (const k of [
    "account",
    "workspace",
    "base",
    "state",
    "providerLock",
    "moduleLock",
    "binaryHash",
    "jsonHash",
  ] as const)
    if (!e.plan[k] || e.plan[k] !== e.live[k]) return false;
  if (
    !["opa", "checkov", "infracost_budget"].every((name) =>
      e.gates.some((g) => g.name === name && sameHashes(g, q)),
    )
  )
    return false;
  if (
    e.sandbox.transport !== "https:443" ||
    e.sandbox.defaultDeny !== true ||
    !e.sandbox.hosts.length ||
    !e.sandbox.hosts.every(
      (h) => /^(?:[a-z0-9-]+\.)+[a-z0-9-]+$/.test(h) && e.providerApis.includes(h),
    )
  )
    return false;
  const { scope, calendar, override: o } = e;
  if (
    scope.runId !== q.runId ||
    scope.effect !== "terraform.apply" ||
    scope.planHash !== q.planHash ||
    scope.stage.id !== "window" ||
    !sameStage(scope.stage, q.window) ||
    scope.stage.iteration !== q.stage.iteration ||
    scope.stage.branch !== q.stage.branch ||
    calendar.name !== "changes" ||
    !calendar.version ||
    !Number.isSafeInteger(now) ||
    calendar.observedAt !== now
  )
    return false;
  const person = (actor: string) => (Object.hasOwn(e.people, actor) ? e.people[actor] : undefined);
  const excluded = new Set<string>();
  for (const actor of [e.requester, ...e.contributors]) {
    const id = person(actor)?.id;
    if (!id) return false;
    excluded.add(id);
  }
  if (calendar.inWindow !== true) {
    if (
      !o ||
      o.runId !== q.runId ||
      o.planHash !== q.planHash ||
      o.effect !== scope.effect ||
      !sameStage(o.stage, scope.stage) ||
      o.actorKind !== "user" ||
      o.calendar !== calendar.name ||
      !o.id ||
      o.id !== q.overrideId ||
      !o.incident.trim() ||
      !o.reason.trim() ||
      o.calendarVersion !== calendar.version ||
      !Number.isSafeInteger(o.expiresAt) ||
      !Number.isSafeInteger(o.recordedAt) ||
      !(o.recordedAt <= now && now < o.expiresAt) ||
      !e.overrideRole ||
      o.role !== e.overrideRole
    )
      return false;
    const actor = person(o.actor);
    if (!actor?.id || excluded.has(actor.id) || !actor.roles.includes(o.role)) return false;
  }
  if (o) {
    const actor = person(o.actor);
    if (!actor?.id) return false;
    excluded.add(actor.id);
  }
  const platform = new Set<string>(),
    security = new Set<string>();
  for (const vote of e.approvals) {
    const actor = person(vote.actor);
    if (!actor?.id || excluded.has(actor.id) || !sameHashes(vote, q)) continue;
    if (actor.roles.includes("platform")) platform.add(actor.id);
    if (actor.roles.includes("security")) security.add(actor.id);
  }
  return (
    platform.size >= 2 &&
    (e.touchesIam === false ||
      [...security].some((id) => platform.size - Number(platform.has(id)) >= 2))
  );
}

type Receipt = Hashes & { grantId: string; status: "reserved" | "applied"; overrideId?: string };
const denied = { ok: false, error: "denied" } as const;
const unknown = { ok: false, error: "outcome_unknown" } as const;
const fileKey = (value: unknown) =>
  createHash("sha256").update(JSON.stringify(value)).digest("hex");

/** Private local coordinator directory. Exclusive fsynced reservation precedes mint and
 * survives a lost response. A retry returns a receipt or reconciles; it never resubmits. */
export function createApplyGrantBroker<C>(options: ApplyGrantOptions<C>) {
  const pathFor = (q: ApplyIntent) =>
    join(options.directory, fileKey([q.runId, q.stage.id, q.stage.branch, q.stage.iteration]));
  const persist = (q: ApplyIntent, receipt: Receipt, exclusive = false) =>
    writePrivateFile(pathFor(q), Buffer.from(JSON.stringify(receipt)), exclusive);
  async function lookup(q: ApplyIntent): Promise<ApplyGrantResult | undefined> {
    try {
      const at = options.now(),
        e = options.observe(q, at);
      if (
        !e ||
        e.channel !== "terraform.apply" ||
        q.stage.id !== "apply" ||
        e.runId !== q.runId ||
        !sameStage(e.stage, q.stage)
      )
        return denied;
      let previous: Receipt;
      try {
        previous = JSON.parse(readFileSync(pathFor(q), "utf8"));
      } catch (error) {
        if (missing(error)) return undefined;
        throw error;
      }
      if (!sameHashes(previous, q)) return denied;
      if (previous.status !== "applied") {
        if (!(await options.confirmed?.(previous.grantId, q))) return unknown;
        await options.revoke(previous.grantId);
        persist(q, { ...previous, status: "applied" });
      }
      return { ok: true, grantId: previous.grantId };
    } catch {
      return unknown;
    }
  }
  return {
    lookup,
    async submit(
      q: ApplyIntent,
      execute: (credential: C, scope: ApplyGrantScope) => Promise<void>,
    ): Promise<ApplyGrantResult> {
      try {
        const previous = await lookup(q);
        if (previous) return previous;
        const at = options.now(),
          evidence = options.observe(q, at);
        if (!evidence) return denied;
        if (!authorize(q, evidence, at)) return denied;
        const overrideId = evidence.calendar.inWindow ? undefined : evidence.override?.id;
        const overridePath = overrideId
          ? join(options.directory, `override-${fileKey(overrideId)}`)
          : undefined;
        if (overridePath && existsSync(overridePath)) return denied;
        const grantId = randomUUID();
        const receipt: Receipt = {
          planHash: q.planHash,
          binaryHash: q.binaryHash,
          jsonHash: q.jsonHash,
          grantId,
          status: "reserved",
          ...(overrideId && { overrideId }),
        };
        persist(q, receipt, true);
        const scope = {
          grantId,
          account: evidence.plan.account,
          workspace: evidence.plan.workspace,
          hosts: [...evidence.sandbox.hosts],
          transport: "https:443" as const,
          expiresAt: at + 60000,
          binaryHash: q.binaryHash,
        };
        let dispatched = false;
        try {
          const credential = await options.issue({ ...scope, hosts: [...scope.hosts] });
          const now = options.now(),
            fresh = options.observe(q, now);
          if (
            now < at ||
            now >= scope.expiresAt ||
            !fresh ||
            !authorize(q, fresh, now) ||
            fresh.plan.account !== scope.account ||
            fresh.plan.workspace !== scope.workspace ||
            !scope.hosts.every((h) => fresh.sandbox.hosts.includes(h)) ||
            !fresh.sandbox.hosts.every((h) => scope.hosts.includes(h)) ||
            (!fresh.calendar.inWindow && fresh.override?.id !== overrideId)
          )
            return denied;
          // Claim the override at handoff. Another process can win between the
          // initial inspection and credential issuance, so the exclusive link is decisive.
          if (!fresh.calendar.inWindow && overridePath) {
            try {
              writePrivateFile(overridePath, Buffer.from(grantId), true);
            } catch (error) {
              if ((error as NodeJS.ErrnoException).code === "EEXIST") return denied;
              throw error;
            }
          }
          dispatched = true;
          await execute(credential, scope);
        } finally {
          await options.revoke(grantId);
          // Release a pre-dispatch reservation only after revocation succeeds.
          if (!dispatched) unlinkSync(pathFor(q));
        }
        persist(q, { ...receipt, status: "applied" });
        return { ok: true, grantId };
      } catch {
        return unknown;
      }
    },
  };
}
