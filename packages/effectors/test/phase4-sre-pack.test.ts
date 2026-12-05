import { readFileSync } from "node:fs";
import type { HandoffBinding, Principal } from "@agentrail/contracts";
import {
  canonical,
  digestOf,
  type EffectRequest,
  type HandoffAuthority,
  hashBytes,
  readSpawnInput,
} from "@agentrail/workflow";
import { expect, it } from "vitest";
import {
  authorizeChildOutput,
  buildDevHandoff,
  childOutputClassification,
  createRunbookEffector,
  onCallEscalation,
  previewRunbook,
  type RunbookBroker,
  type RunbookDispatch,
  type RunbookPlan,
  reproductionInput,
  sloRecovered,
  sloRecoveryCheck,
} from "../src/sre/index.ts";

const human: Principal = { kind: "user", id: "oncall-2" };
const plan: RunbookPlan = {
  tenant: "acme",
  team: "sre",
  incident: "restricted-incident",
  run_id: "run",
  runbook: "scale_deployment",
  revision: digestOf("scale v1"),
  target: "checkout",
  replicas: 3,
};
const policy = { ...plan, runId: "run", maxReplicas: 4 };
const observed = { state_hash: digestOf("deployment version"), current_replicas: 2 };
const boundHash = digestOf({ plan, observed });
const facts: RunbookDispatch = {
  plan,
  policy,
  observed,
  approval: {
    id: "approval-1",
    actor: human,
    onCall: true,
    independent: true,
    active: true,
    channel: "web",
    hash: boundHash,
  },
};
const request: EffectRequest = {
  effect: "runbook.exec",
  stage: { id: "act", attempt: 1 },
  workItem: {
    id: "work",
    source: { type: "pagerduty.incident_triggered" },
    requester: { kind: "user", id: "requester" },
    title: "incident",
    domain: "sre",
    createdAt: "2026-12-01T00:00:00Z",
  },
  runId: "run",
  params: {},
  idempotencyKey: "key",
  approval: { approvalId: "approval-1", bindsTo: [{ name: "mitigation_plan", hash: boundHash }] },
};
const signal = new AbortController().signal;
function apply(current: RunbookDispatch, effect = request) {
  const applied: string[] = [];
  const effector = createRunbookEffector({
    withSubmission(_request, _signal, dispatch) {
      return dispatch(current, async (checked) => {
        applied.push(checked.hash);
        return "applied";
      });
    },
  });
  return effector.apply(effect, signal).then((result) => ({ result, applied }));
}

it("pins the installed workflow and a read-only investigation profile", () => {
  const read = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8");
  const workflow = read("../../../packs/sre/workflows/sre.investigate.yaml");
  expect(workflow).toBe(read("../../../examples/workflows/sre.investigate.yaml"));
  expect(workflow).toContain("gates: [citations_resolve]");
  expect(workflow).toContain("permissions: read_only");
  expect(workflow).toContain("inputs: [sanitize.reproduction]");
  expect(read("../../../packs/sre/profiles/sre-readonly.yaml")).toBe(
    read("../../../examples/profiles/sre-readonly.yaml"),
  );
  const schema = JSON.parse(read("../../../packs/sre/skills/sre/schemas/reproduction.v1.json"));
  expect(digestOf(schema)).toBe(reproductionInput.schemaDigest);
  expect(workflow).toContain(reproductionInput.schemaDigest);
});

it("submits the exact approved preview, constrained by revision, target and replica bound", async () => {
  expect(previewRunbook(plan, policy, observed)?.hash).toBe(boundHash);
  expect(await apply(facts)).toEqual({
    result: { ok: true, result: { dryRunHash: boundHash } },
    applied: [boundHash],
  });
  for (const invalid of [
    { replicas: 5 },
    { replicas: -1 },
    { replicas: NaN },
    { revision: digestOf("untrusted") },
    { target: "production-db" },
    { tenant: "other" },
  ]) {
    expect(previewRunbook({ ...plan, ...invalid }, policy, observed)).toBeUndefined();
  }
});

it("reconciles a lost submission reply with the same key and approval hash across effector restarts", async () => {
  let accepted: { key: string; hash: string } | undefined;
  let writes = 0;
  const broker: RunbookBroker = {
    async withSubmission(req, _signal, dispatch) {
      if (accepted?.key === req.idempotencyKey)
        return accepted.hash === req.approval?.bindsTo[0]?.hash ? "applied" : "refused";
      return dispatch(facts, async (checked) => {
        writes++;
        accepted = { key: req.idempotencyKey, hash: checked.hash };
        throw new Error("test lost reply");
      });
    },
  };
  expect(await createRunbookEffector(broker).apply(request, signal)).toMatchObject({
    ok: false,
    retryable: true,
  });
  expect(await createRunbookEffector(broker).apply(request, signal)).toEqual({
    ok: true,
    result: { dryRunHash: boundHash },
  });
  expect(writes).toBe(1);
});

it("refuses drift, stale decisions, revoked roles and non-independent actors at submission", async () => {
  for (const changed of [
    { ...facts, plan: { ...plan, replicas: 2 } },
    { ...facts, observed: { ...observed, state_hash: digestOf("new version") } },
    ...[
      { hash: digestOf("stale") },
      { id: "other" },
      { onCall: false },
      { active: false },
      { independent: false },
      { channel: "slack" },
      { actor: { kind: "bot" as const, id: "bot" } },
    ].map((change) => ({ ...facts, approval: { ...facts.approval, ...change } })),
  ]) {
    const { result, applied } = await apply(changed);
    expect(result.ok).toBe(false);
    expect(applied).toEqual([]);
  }
});

it("emits only an opaque escalation reference at ten minutes while the request is unanswered", () => {
  const pending = {
    tenant: "private-name",
    team: "restricted-team",
    runId: "restricted title",
    approvalId: "private approval",
    requestedAtMs: 1000,
    state: "pending" as const,
    escalated: false,
  };
  const escalationKey = "test-escalation-hmac-key";
  expect(onCallEscalation(pending, 600999, escalationKey)).toBeUndefined();
  expect(onCallEscalation(pending, 601000, "")).toBeUndefined();
  const due = onCallEscalation(pending, 601000, escalationKey);
  expect(due).toEqual({
    kind: "sre.oncall_escalation",
    requestRef: expect.stringMatching(/^sha256:[a-f0-9]{64}$/),
  });
  expect(onCallEscalation(pending, 602000, escalationKey)).toEqual(due);
  expect(onCallEscalation(pending, 602000, "other-escalation-hmac-key")).not.toEqual(due);
  expect(
    onCallEscalation({ ...pending, state: "answered" }, 602000, escalationKey),
  ).toBeUndefined();
  expect(onCallEscalation({ ...pending, escalated: true }, 602000, escalationKey)).toBeUndefined();
});

it("requires continuous in-scope post-mitigation recovery inside the live verification window", () => {
  const target = {
    ...plan,
    dryRunHash: boundHash,
    slo: "checkout-latency-p99",
    appliedAtMs: 1000,
    maxLatencyMs: 500,
  };
  const good = {
    targetHash: digestOf(target),
    startMs: 1000,
    endMs: 601000,
    complete: true,
    worstP99Ms: 500,
  };
  expect(sloRecovered(target, good, good.endMs)).toBe(true);
  expect(sloRecoveryCheck(target, good, good.endMs).result).toBe("pass");
  expect(sloRecoveryCheck(target, undefined, good.startMs).result).toBe("pending");
  expect(sloRecoveryCheck(target, undefined, 1801000).result).toBe("fail");
  for (const bad of [
    { targetHash: digestOf("other") },
    { startMs: 999 },
    { endMs: 600999 },
    { endMs: 1801001 },
    { complete: false },
    { worstP99Ms: 501 },
  ]) {
    const o = { ...good, ...bad };
    expect(sloRecovered(target, o, o.endMs)).toBe(false);
  }
});

const derivative = { steps: ["Open a fixture checkout"], expected: "Returns within the SLO" };
const encoded = new TextEncoder().encode(canonical(derivative));
const sourceHash = digestOf("restricted source");
const binding: HandoffBinding = {
  name: reproductionInput.name,
  type: reproductionInput.type,
  schemaDigest: reproductionInput.schemaDigest,
  hash: hashBytes(encoded),
  sourceHash,
  sizeBytes: encoded.length,
  classification: "restricted",
  secretScan: { result: "pass", evidenceHash: digestOf("scan") },
  sanitizationApprovalId: "approval-2",
};
const scope = {
  parentRunId: "parent",
  childRunId: "child",
  workflow: "web.issue-to-pr@1",
  caller: human,
};
const accepted = {
  binding,
  sourceClassification: "restricted" as const,
  callerCanRead: true,
  childCanRead: true,
  sameTenantAndTeam: true,
  retained: true,
  restrictedOutputsEnforced: true,
  validated: { hash: binding.hash, schemaDigest: binding.schemaDigest, redacted: true as const },
  scan: {
    hash: binding.hash,
    result: "pass" as const,
    evidenceHash: binding.secretScan.evidenceHash,
  },
  approval: {
    id: "approval-2",
    actor: human,
    sourceHash,
    derivativeHash: binding.hash,
    canReadSource: true,
  },
};
type Facts = NonNullable<ReturnType<HandoffAuthority["inspect"]>>;
const catalog = (facts: Facts): HandoffAuthority => ({
  inspect: () => facts,
  read: async () => encoded,
});

it("binds the sanitized dev child to canonical approved bytes and rechecks grants on read", async () => {
  const authority = catalog(accepted);
  expect(buildDevHandoff(authority, scope, sourceHash, binding)).toEqual({
    ok: true,
    value: binding,
  });
  expect(await readSpawnInput(authority, scope, reproductionInput, binding)).toEqual({
    ok: true,
    value: derivative,
  });
  expect(
    (
      await readSpawnInput(
        catalog({ ...accepted, childCanRead: false }),
        scope,
        reproductionInput,
        binding,
      )
    ).ok,
  ).toBe(false);
  const changedBytes = { ...authority, read: async () => new Uint8Array(encoded.length) };
  expect((await readSpawnInput(changedBytes, scope, reproductionInput, binding)).ok).toBe(false);
});

it("blocks a missing or unauthorized derivative approval, failed scan or unverifiable output floor", () => {
  const { approval, ...unsigned } = accepted;
  const { sanitizationApprovalId: _, ...unbound } = binding;
  const { scan, ...unscanned } = accepted;
  const denied: Facts[] = [
    unsigned,
    { ...unsigned, binding: unbound },
    { ...accepted, approval: { ...approval, canReadSource: false } },
    { ...accepted, approval: { ...approval, actor: { kind: "bot", id: "agent" } } },
    { ...accepted, approval: { ...approval, derivativeHash: digestOf("different") } },
    { ...accepted, approval: { ...approval, sourceHash: digestOf("other source") } },
    { ...accepted, scan: { ...scan, result: "fail" } },
    { ...accepted, scan: { ...scan, hash: digestOf("other bytes") } },
    { ...accepted, restrictedOutputsEnforced: false },
    { ...accepted, sameTenantAndTeam: false },
    { ...accepted, retained: false },
    { ...accepted, binding: { ...binding, classification: "normal" } },
  ];
  for (const bad of denied)
    expect(buildDevHandoff(catalog(bad), scope, sourceHash, binding).ok).toBe(false);
  expect(buildDevHandoff(catalog(unscanned as Facts), scope, sourceHash, binding).ok).toBe(false);
});

it("keeps every child output restricted until a human declassifies those exact bytes and destination", () => {
  const bytes = new TextEncoder().encode("proposed PR title and body");
  const destination = "forge:acme/checkout:pr";
  const release = {
    purpose: "declassify" as const,
    childRunId: scope.childRunId,
    actor: human,
    sourceHash,
    derivativeHash: binding.hash,
    outputHash: hashBytes(bytes),
    destination,
    canReadSource: true,
  };
  expect(childOutputClassification(scope.childRunId, binding, bytes, destination)).toBe(
    "restricted",
  );
  expect(childOutputClassification(scope.childRunId, binding, bytes, "artifact:report")).toBe(
    "restricted",
  );
  expect(childOutputClassification(scope.childRunId, binding, bytes, destination, release)).toBe(
    "normal",
  );
  const sink = { destination, audienceWithinSourceAcl: false };
  expect(authorizeChildOutput(scope.childRunId, binding, bytes, sink).ok).toBe(false);
  expect(
    authorizeChildOutput(scope.childRunId, binding, bytes, {
      ...sink,
      audienceWithinSourceAcl: true,
    }),
  ).toEqual({ ok: true, classification: "restricted" });
  expect(authorizeChildOutput(scope.childRunId, binding, bytes, sink, release)).toEqual({
    ok: true,
    classification: "normal",
  });
  for (const invalid of [
    { childRunId: "other" },
    { canReadSource: false },
    { destination: "another repo" },
    { outputHash: digestOf("stale") },
    { sourceHash: digestOf("other") },
  ]) {
    expect(
      childOutputClassification(scope.childRunId, binding, bytes, destination, {
        ...release,
        ...invalid,
      }),
    ).toBe("restricted");
  }
});
