import type { Actor } from "@agentrail/contracts";
import {
  type Artifact,
  type Command,
  type Config,
  eventNames,
  type Input,
  inputSchema,
  owners,
  type Reason,
  type Recorded,
  type RunEvent,
} from "./catalog.ts";
import { freshGates, type GateState, type Run, type Status } from "./state.ts";
import { transitions } from "./transitions.ts";

const unique = (xs: string[]) => new Set(xs).size === xs.length;
function eligible(c: Config, actor: string, a: Artifact) {
  return (
    c.approvers.includes(actor) &&
    actor !== c.agent &&
    actor !== a.lastPusher &&
    actor !== c.starter &&
    (c.excludeRequester === false || actor !== c.requester)
  );
}
const mandatory = (g: GateState) => g.enforcement.endsWith("_mandatory");
const passed = (g: GateState) => g.result === "pass" || g.result === "waived";
const cleared = (s: Run) =>
  s.gates.every(
    (g) =>
      g.enforcement === "shadow" ||
      (g.result !== "pending" && g.result !== "retrying" && (!mandatory(g) || passed(g))),
  );
const verification = (s: Run): Status =>
  s.resume === "verifying_live" || s.status === "verifying_live" ? "verifying_live" : "verifying";
function setGate(s: Run, id: string, result: GateState["result"]): Run {
  return { ...s, gates: s.gates.map((g) => (g.id === id ? { ...g, result } : g)) };
}
function blocked(s: Run, reason: Reason, resume: Status): Run {
  return { ...s, status: "blocked", reason, resume };
}
function implement(s: Run): Run {
  return {
    ...s,
    status: "running",
    artifact: null,
    approvals: [],
    approvalId: null,
    gates: [],
    branches: [],
    reason: null,
    resume: null,
    input: null,
  };
}
function submitted(s: Run, artifact: Artifact, carry = false): Run {
  const approvals = carry
    ? s.approvals
        .filter((a) => eligible(s.config, a.actor, artifact))
        .map((a) => ({ ...a, hash: artifact.hash }))
    : [];
  return {
    ...s,
    status: s.stage === "plan" ? "awaiting_approval" : "verifying",
    artifact,
    gates: freshGates(s.config.gates),
    approvals,
    approvalId: null,
    reason: null,
    resume: null,
    pausedFrom: null,
    input: null,
    branches: [],
  };
}
function failure(s: Run, key: string, fingerprint: string): Run {
  const next = setGate(s, key, "fail");
  if (verification(s) === "verifying_live") return { ...next, status: "rolling_back" };
  const repeated = s.lastFailure === fingerprint;
  next.lastFailure = fingerprint;
  if (repeated || s.human || s.retries >= (s.config.max_gate_retries ?? 2))
    return blocked(next, "gate_failed", "verifying");
  return { ...implement(next), retries: s.retries + 1 };
}

function evolve(s: Run, c: Command, actor: Actor, legacy: boolean): Run | null {
  const user = actor.kind === "user" ? actor.id : null;
  const requester = user !== null && user === s.config.requester;
  const system = actor.kind === "system";
  const artifact = s.artifact;
  const applied = !legacy && verification(s) === "verifying_live";
  switch (c.type) {
    case "create":
      return null;
    case "start":
      return system ? { ...s, status: "provisioning" } : null;
    case "provisioned":
      return system ? { ...s, status: "running" } : null;
    case "stage_completed":
      return system && s.stage === c.stage
        ? { ...s, stage: c.risk === "low" ? "implement" : "plan" }
        : null;
    case "submit": {
      const editable =
        s.status !== "blocked" ||
        s.reason === "gate_error" ||
        (legacy && s.reason === "gate_failed");
      if (s.status === "paused" && s.pausedFrom === "awaiting_input" && s.input !== "gate")
        return null;
      if (
        !system ||
        !editable ||
        s.resume === "verifying_live" ||
        (s.status === "awaiting_input" && s.input !== "gate") ||
        s.stage === "triage" ||
        s.branches.length ||
        artifact?.hash === c.artifact.hash
      )
        return null;
      return submitted(s, c.artifact);
    }
    case "rebase":
      if (!system || !artifact || s.stage !== "implement" || c.artifact.hash === artifact.hash)
        return null;
      return submitted(
        s,
        c.artifact,
        c.clean && !!artifact.patchId && artifact.patchId === c.artifact.patchId,
      );
    case "gate_result": {
      const g = s.gates.find((g) => g.id === c.gate);
      if (!system || artifact?.hash !== c.hash || !g || !["pending", "retrying"].includes(g.result))
        return null;
      // Reports in a tier can arrive in either order. Later tiers wait for cheaper checks.
      if (
        s.gates.some(
          (other) =>
            (legacy || other.enforcement !== "shadow") &&
            (other.tier ?? 0) < (g.tier ?? 0) &&
            (other.result === "pending" || other.result === "retrying"),
        )
      )
        return null;
      const result = c.result.kind;
      if (result === "error" && g.result === "pending") return setGate(s, g.id, "retrying");
      const next = setGate(s, g.id, result);
      if (result === "inconclusive" && g.enforcement !== "shadow")
        return { ...next, status: "awaiting_input", input: "gate", resume: s.status };
      if (!mandatory(g)) return next;
      if (result === "error") return blocked(next, "gate_error", s.status);
      if (c.result.kind === "fail") return failure(s, g.id, c.result.fingerprint);
      return next;
    }
    case "finish_verification": {
      if (
        !system ||
        artifact?.hash !== c.hash ||
        s.gates.some((g) => g.enforcement !== "shadow" && g.result === "retrying")
      )
        return null;
      const missing = s.gates.find((g) => mandatory(g) && g.result === "pending");
      if (missing) return failure(s, missing.id, `missing:${missing.id}`);
      if (!cleared(s)) return null;
      if (s.status === "verifying_live") return { ...s, status: "succeeded" };
      const auto =
        s.config.autoApprove && !s.gates.some((g) => g.enforcement === "advisory" && !passed(g));
      const verified = { ...s, lastFailure: null };
      if (auto || s.approvals.length >= (s.config.approvalCount ?? 1))
        return {
          ...verified,
          status: "approved",
          approvalId: `${s.config.runId}:decision:${s.revision + 1}`,
        };
      return { ...verified, status: "awaiting_approval" };
    }
    case "approve": {
      if (
        !user ||
        artifact?.hash !== c.hash ||
        !eligible(s.config, user, artifact) ||
        s.approvals.some((a) => a.actor === user)
      )
        return null;
      const approvals = [...s.approvals, { actor: user, hash: c.hash }];
      if (approvals.length < (s.config.approvalCount ?? 1)) return { ...s, approvals };
      if (s.stage === "plan") return { ...implement(s), stage: "implement" };
      return {
        ...s,
        approvals,
        status: "approved",
        approvalId: `${s.config.runId}:decision:${s.revision + 1}`,
      };
    }
    case "apply":
      return actor.kind === "effector" &&
        actor.approvalId === s.approvalId &&
        artifact?.hash === c.hash &&
        cleared(s)
        ? { ...s, status: "applying" }
        : null;
    case "effect_completed":
      return system && artifact?.hash === c.hash
        ? { ...s, status: "verifying_live", gates: freshGates(s.config.liveGates) }
        : null;
    case "rollback_completed":
      return system ? { ...s, status: "rolled_back" } : null;
    case "waive": {
      const g = s.gates.find((g) => g.id === c.gate);
      if (
        !user ||
        requester ||
        user === s.config.agent ||
        (!legacy && (user === s.config.starter || user === artifact?.lastPusher)) ||
        !s.config.overrideActors.includes(user) ||
        !c.reason.trim() ||
        artifact?.hash !== c.hash ||
        g?.enforcement !== "soft_mandatory" ||
        !["fail", "error"].includes(g.result)
      )
        return null;
      return { ...setGate(s, g.id, "waived"), status: verification(s), reason: null, resume: null };
    }
    case "resolve_gate": {
      const g = s.gates.find((g) => g.id === c.gate);
      if (
        !user ||
        artifact?.hash !== c.hash ||
        !eligible(s.config, user, artifact) ||
        s.input !== "gate" ||
        g?.result !== "inconclusive"
      )
        return null;
      const next = {
        ...setGate(s, g.id, c.pass ? "pass" : "fail"),
        status: verification(s),
        resume: null,
        input: null,
      };
      return !c.pass && mandatory(g) ? failure(next, g.id, `inconclusive:${g.id}`) : next;
    }
    case "reject":
      return !applied && user && (requester || (artifact && eligible(s.config, user, artifact)))
        ? { ...s, status: "rejected" }
        : null;
    case "request_changes":
      return user && artifact && eligible(s.config, user, artifact) ? implement(s) : null;
    case "block":
      return system ? blocked(s, c.reason, s.status) : null;
    case "lease_expired":
      return system ? { ...s, status: "stalled", resume: s.status } : null;
    case "retry": {
      if (!system || !s.resume || s.reason === "gate_failed") return null;
      const gates =
        s.reason === "gate_error"
          ? s.gates.map((g) => (g.result === "error" ? { ...g, result: "pending" as const } : g))
          : s.gates;
      return { ...s, status: s.resume, resume: null, reason: null, gates };
    }
    case "guide":
    case "take_over":
      return requester && s.reason === "gate_failed"
        ? { ...implement(s), human: c.type === "take_over" }
        : null;
    case "ask":
      return system ? { ...s, status: "awaiting_input", input: "question" } : null;
    case "respond":
      return requester && s.input === "question" ? { ...s, status: "running", input: null } : null;
    case "pause":
      return system ? { ...s, status: "paused", pausedFrom: s.status } : null;
    case "resume":
      return system && s.pausedFrom ? { ...s, status: s.pausedFrom, pausedFrom: null } : null;
    case "timer_fired":
      return system ? { ...s, status: applied ? "rolling_back" : "expired" } : null;
    case "cancel":
      return !applied && (system || requester) ? { ...s, status: "canceled" } : null;
    case "fanout":
      return system && s.stage === "implement" && !s.branches.length && unique(c.branches)
        ? { ...s, branches: c.branches.map((id) => ({ id, artifact: null })) }
        : null;
    case "branch_completed":
      return system && s.branches.some((b) => b.id === c.branch && !b.artifact)
        ? {
            ...s,
            branches: s.branches.map((b) =>
              b.id === c.branch ? { ...b, artifact: c.artifact } : b,
            ),
          }
        : null;
    case "select": {
      const selected = s.branches.find((b) => b.id === c.branch);
      return (system || requester) && selected?.artifact && s.branches.every((b) => b.artifact)
        ? submitted(s, selected.artifact)
        : null;
    }
    case "iterate":
      return system && cleared(s) && s.iteration < (s.config.maxIterations ?? 1)
        ? { ...implement(s), iteration: s.iteration + 1 }
        : null;
    case "no_op":
      return system && s.stage === "triage" ? { ...s, status: "no_op" } : null;
    case "fail":
      return system ? { ...s, status: "failed" } : null;
  }
}

function owner(s: Run) {
  switch (s.status) {
    case "blocked":
      return s.reason && owners[s.reason];
    case "queued":
    case "stalled":
      return "pool_operator";
    case "awaiting_approval":
      return "approver";
    case "awaiting_input":
      return s.input === "gate" ? "approver" : "requester";
    case "paused":
      return s.wait?.owner ?? null;
    default:
      return null;
  }
}
// Replay v1 decisions with the guards in force when they were recorded.
function transition(
  s: Run | null,
  input: Input,
  actor: Actor,
  version: Recorded["typeVersion"],
): Run | null {
  const { command: c, at, revision } = input;
  const legacy = version === 1;
  const destinations =
    legacy && s?.status === "verifying_live" && c.type === "cancel"
      ? ["canceled"]
      : transitions[c.type][s?.status ?? "initial"];
  if (
    revision !== (s?.revision ?? 0) ||
    at < (s?.at ?? 0) ||
    !Number.isSafeInteger(at) ||
    !destinations
  )
    return null;
  if (
    c.type === "timer_fired" ? !s?.wait || at < s.wait.deadline : s?.wait && at >= s.wait.deadline
  )
    return null;
  let next: Run | null = null;
  if (c.type === "create" && actor.kind === "system") {
    const { config } = c;
    if (![config.gates, config.liveGates].every((gs) => unique(gs.map((g) => g.id)))) return null;
    next = {
      config,
      status: "queued",
      revision,
      at,
      stage: "triage",
      artifact: null,
      gates: [],
      approvals: [],
      approvalId: null,
      reason: null,
      resume: null,
      pausedFrom: null,
      wait: null,
      retries: 0,
      lastFailure: null,
      branches: [],
      iteration: 1,
      input: null,
      human: false,
    };
  } else if (s) next = evolve(s, c, actor, legacy);
  if (!next || !destinations.includes(next.status)) return null;
  const who = owner(next);
  const keep = s?.wait && (next.status === s.status || c.type === "pause" || c.type === "resume");
  const deadline = keep && s?.wait ? s.wait.deadline : at + next.config.waitMs;
  if (who && !Number.isSafeInteger(deadline)) return null;
  return { ...next, at, revision: revision + 1, wait: who ? { owner: who, deadline } : null };
}
// Evaluate a current command without choosing a persistence format.
export function previewTransition(
  request: Omit<Input, "at">,
  s: Run | null,
  actor: Actor,
  now: number,
): Run | null {
  const parsed = inputSchema.safeParse({ ...request, at: now });
  return parsed.success ? transition(s, parsed.data, actor, 2) : null;
}

// Invalid or outdated commands emit no facts. Neither entry point reads the clock.
export function decide(
  request: Omit<Input, "at">,
  s: Run | null,
  actor: Actor,
  now: number,
): RunEvent[] {
  const input = { command: request.command, revision: request.revision, at: now };
  return transition(s, input, actor, 2)
    ? [{ type: eventNames[input.command.type], typeVersion: 2, payload: input }]
    : [];
}
export function reduce(s: Run | null, e: Recorded): Run | null {
  return (e.typeVersion === 1 || e.typeVersion === 2) &&
    e.type === eventNames[e.payload.command.type]
    ? (transition(s, e.payload, e.actor, e.typeVersion) ?? s)
    : s;
}
