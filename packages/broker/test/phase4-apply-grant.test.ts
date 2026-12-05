import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  type ApplyEvidence,
  type ApplyIntent,
  createApplyGrantBroker,
} from "../src/devops/index.ts";

const hash = (n: number) => `sha256:${String(n).repeat(64)}`;
const intent: ApplyIntent = {
  window: { id: "window", attempt: 1 },
  overrideId: "ov1",
  runId: "run1",
  stage: { id: "apply", attempt: 1 },
  planHash: hash(1),
  binaryHash: hash(2),
  jsonHash: hash(3),
};
const plan = {
  ...intent,
  account: "test-account",
  workspace: "prod",
  base: "base1",
  state: "lineage:1",
  providerLock: hash(4),
  moduleLock: hash(5),
};
const now = 10000;
const scope = {
  runId: intent.runId,
  stage: { id: "window", attempt: 1 },
  planHash: intent.planHash,
  effect: "terraform.apply",
};
const override = {
  ...scope,
  id: "ov1",
  actor: "commander",
  actorKind: "user",
  calendar: "changes",
  role: "oncall",
  reason: "restore service",
  incident: "inc1",
  calendarVersion: "v1",
  recordedAt: now - 10,
  expiresAt: now + 100,
};
let evidence: ApplyEvidence;
let dir: string;
const issue = vi.fn(async () => "test-token-scoped");
const revoke = vi.fn(async () => {});
const submit = vi.fn(async () => {});
const broker = () =>
  createApplyGrantBroker({
    directory: dir,
    now: () => now,
    observe: () => evidence,
    issue,
    revoke,
  });
const vote = (actor: string) => ({
  actor,
  planHash: hash(1),
  binaryHash: hash(2),
  jsonHash: hash(3),
});
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "sf-p4-09-"));
  issue.mockClear();
  revoke.mockClear();
  submit.mockClear();
  evidence = {
    channel: "terraform.apply",
    runId: "run1",
    stage: intent.stage,
    plan,
    live: { ...plan },
    requester: "author",
    contributors: ["editor"],
    people: {
      author: { id: "A", roles: [] },
      editor: { id: "E", roles: [] },
      p: { id: "P", roles: ["platform"] },
      q: { id: "Q", roles: ["platform"] },
      commander: { id: "C", roles: ["oncall", "platform"] },
    },
    approvals: [vote("p"), vote("q")],
    gates: ["opa", "checkov", "infracost_budget"].map((name) => ({ ...intent, name })),
    touchesIam: false,
    scope,
    calendar: { name: "changes", version: "v1", observedAt: now, inWindow: true },
    overrideRole: "oncall",
    providerApis: ["api.provider.test"],
    sandbox: { transport: "https:443", defaultDeny: true, hosts: ["api.provider.test"] },
  };
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));
async function denied() {
  expect((await broker().submit(intent, submit)).ok).toBe(false);
  expect(issue).not.toHaveBeenCalled();
  expect(submit).not.toHaveBeenCalled();
}
for (const field of [
  "account",
  "workspace",
  "base",
  "state",
  "providerLock",
  "moduleLock",
  "binaryHash",
  "jsonHash",
] as const) {
  it(`refuses drift in ${field}`, async () => {
    evidence.live[field] = "changed";
    await denied();
  });
}
for (const claim of [
  { workItem: { labels: ["emergency"] } },
  { workItem: { params: { in_change_window: true } } },
  { agentClaim: { inWindow: true } },
]) {
  it(`ignores ${JSON.stringify(claim)} outside the calendar`, async () => {
    evidence.calendar.inWindow = false;
    expect((await broker().submit({ ...intent, ...claim }, submit)).ok).toBe(false);
    expect(issue).not.toHaveBeenCalled();
  });
}
it("withholds credentials on missing or substituted gate evidence", async () => {
  evidence.gates[0] = { ...intent, name: "opa", jsonHash: hash(9) };
  await denied();
  evidence.gates = [];
  await denied();
});
it("denies a planning identity even with a copied apply request", async () => {
  evidence.channel = "plan";
  await denied();
});
it("confines each grant to the approved target, egress and TTL and revokes it", async () => {
  expect((await broker().submit(intent, submit)).ok).toBe(true);
  expect(issue).toHaveBeenCalledWith(
    expect.objectContaining({
      account: plan.account,
      workspace: plan.workspace,
      hosts: evidence.providerApis,
      expiresAt: now + 60000,
    }),
  );
  expect(revoke).toHaveBeenCalledTimes(1);
});
for (const sandbox of [
  { defaultDeny: false, hosts: ["api.provider.test"] },
  { defaultDeny: true, hosts: ["evil.test"] },
  { defaultDeny: true, hosts: ["*"] },
]) {
  it(`refuses unconfined sandbox ${JSON.stringify(sandbox)}`, async () => {
    evidence.sandbox = { ...evidence.sandbox, ...sandbox };
    await denied();
  });
}
for (const edit of [
  { actorKind: "agent" },
  { calendar: "secondary" },
  { id: "" },
  { runId: "another" },
  { stage: { id: "window", attempt: 2 } },
  { effect: "other" },
  { planHash: hash(9) },
  { expiresAt: now },
  { recordedAt: now + 1 },
  { calendarVersion: "old" },
  { actor: "p" },
  { actor: "author" },
]) {
  it(`refuses closed-window override ${JSON.stringify(edit)}`, async () => {
    evidence.calendar.inWindow = false;
    evidence.override = { ...override, ...edit };
    await denied();
  });
}
it("excludes the override actor and aliases from quorum", async () => {
  evidence.calendar.inWindow = false;
  evidence.override = override;
  evidence.people.q = { id: "C", roles: ["platform"] };
  await denied();
});
it("refuses two votes by aliases or contributors or against different JSON", async () => {
  evidence.people.q = { id: "P", roles: ["platform"] };
  await denied();
  evidence.people.q = { id: "E", roles: ["platform"] };
  await denied();
  evidence.people.q = { id: "Q", roles: ["platform"] };
  evidence.approvals[1] = { ...vote("q"), jsonHash: hash(8) };
  await denied();
});
it("requires a separate security vote for IAM", async () => {
  evidence.touchesIam = true;
  await denied();
  evidence.people.sec = { id: "S", roles: ["security"] };
  evidence.approvals.push(vote("sec"));
  expect((await broker().submit(intent, submit)).ok).toBe(true);
});
it("spends an override once across concurrent calls and restart", async () => {
  evidence.calendar.inWindow = false;
  evidence.override = override;
  await Promise.all([broker().submit(intent, submit), broker().submit(intent, submit)]);
  expect((await broker().submit(intent, submit)).ok).toBe(true);
  expect(issue).toHaveBeenCalledTimes(1);
  expect(submit).toHaveBeenCalledTimes(1);
});
it("preserves uncertainty after lost acknowledgement", async () => {
  expect(
    (
      await broker().submit(intent, async () => {
        throw Error("lost ack");
      })
    ).ok,
  ).toBe(false);
  expect((await broker().submit(intent, submit)).ok).toBe(false);
  expect(issue).toHaveBeenCalledTimes(1);
  expect(revoke).toHaveBeenCalledTimes(1);
  expect(submit).not.toHaveBeenCalled();
});

it("rechecks the calendar after issuance and can retry a known unsubmitted intent", async () => {
  issue.mockImplementationOnce(async () => {
    evidence.calendar.inWindow = false;
    return "test-token-withheld";
  });
  expect(await broker().submit(intent, submit)).toEqual({ ok: false, error: "denied" });
  expect(submit).not.toHaveBeenCalled();
  expect(revoke).toHaveBeenCalledTimes(1);
  evidence.calendar.inWindow = true;
  expect((await broker().submit(intent, submit)).ok).toBe(true);
});
it("rejects a spent override ID on a second submission", async () => {
  evidence.override = override;
  evidence.calendar.inWindow = false;
  expect((await broker().submit(intent, submit)).ok).toBe(true);
  const next = { ...intent, runId: "another" };
  evidence.runId = next.runId;
  evidence.scope = { ...scope, runId: next.runId };
  evidence.override = { ...override, runId: next.runId };
  expect(await broker().submit(next, submit)).toEqual({ ok: false, error: "denied" });
  expect(submit).toHaveBeenCalledTimes(1);
});
