import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { forgeEffects } from "./exit-recovery/forge.ts";
import { type Recovery, recovery, WORKFLOW } from "./exit-recovery/scenario.ts";
import { SLUG } from "./serve-workers/support.ts";

let r: Recovery | undefined;
afterEach(async () => {
  await r?.close();
  r = undefined;
});

async function gatedTrial(provider: ReturnType<typeof forgeEffects>) {
  const workflow =
    WORKFLOW.replace("outputs: [change]", "outputs: [change]\n      gates: [fixture_policy]") +
    '  gates:\n    fixture_policy: { kind: policy, enforcement: hard_mandatory, pass_when: "true" }\n';
  r = await recovery(provider, { steppedWall: true, files: { "workflows/acme.yaml": workflow } });
  return r;
}

it("EXIT-R3: republishes a refused check run after the PR receipt and restart", async () => {
  const provider = forgeEffects();
  const trial = await gatedTrial(provider);
  provider.refuseCheckCreation(true);
  const run = await trial.start({ target: "github.open_pull_request", point: "after receipt" });
  await trial.waitForCheckpoint("github.open_pull_request", "after receipt");
  await trial.crash();
  expect(provider.refusedCheckCreations()).toBeGreaterThanOrEqual(1);
  expect(trial.h.forge.checks).toHaveLength(0);
  expect((await trial.journal(run, "github.open_pull_request")).settlements).toBe(1);

  provider.refuseCheckCreation(false);
  await trial.restart();
  const done = await trial.finish(run);
  await trial.assertGitHub(run);
  expect(done.events.some((event) => event.type === "gate.pass_completed")).toBe(true);
  await completedCheck(trial, run.id);
}, 90_000);

async function completedCheck(trial: Recovery, runId: string) {
  await trial.h.until(
    async () => trial.h.forge.checks,
    (rows) => rows.some((row) => row.status === "completed"),
    "the gate check to complete",
    10_000,
  );
  expect(trial.h.forge.checks).toMatchObject([
    { external_id: `${runId}:implement:1:pass1`, status: "completed", conclusion: "success" },
  ]);
}

it("finishes the existing check after GitHub commits its creation and loses the reply", async () => {
  const provider = forgeEffects();
  const trial = await gatedTrial(provider);
  const lost = provider.hold("check_run", "after commit");
  const run = await trial.start({ target: "github.open_pull_request", point: "after receipt" });
  await lost.committed;
  lost.drop();
  await trial.waitForCheckpoint("github.open_pull_request", "after receipt");
  await trial.crash();
  expect(trial.h.forge.checks).toMatchObject([{ status: "in_progress" }]);
  await trial.restart();
  await completedCheck(trial, run.id);
  expect(provider.count("check_run")).toBe(1);
}, 90_000);

it("leaves no pending publication after the first attempt succeeds", async () => {
  const provider = forgeEffects();
  const trial = await gatedTrial(provider);
  const run = await trial.start({ target: "github.open_pull_request", point: "after receipt" });
  await trial.waitForCheckpoint("github.open_pull_request", "after receipt");
  await trial.crash();
  await completedCheck(trial, run.id);
  const lookups = () =>
    trial.h.forge.requests.filter(
      (req) => req.method === "GET" && req.path.includes("/check-runs?check_name="),
    ).length;
  const first = lookups();
  expect(first).toBeGreaterThan(0);
  await trial.advanceWall(60_000);
  await trial.restart();
  await trial.finish(run);
  expect(lookups()).toBe(first);
}, 90_000);

it("records one terminal publication failure after a day without failing the PR", async () => {
  const provider = forgeEffects();
  const trial = await gatedTrial(provider);
  provider.refuseCheckCreation(true);
  const run = await trial.start({ target: "github.open_pull_request", point: "after receipt" });
  await trial.waitForCheckpoint("github.open_pull_request", "after receipt");
  await trial.crash();
  await trial.advanceWall(86_400_000);
  provider.refuseCheckCreation(false);
  await trial.restart();
  await trial.finish(run);
  const detail = await trial.wait(
    run.id,
    (d) =>
      d.events.some(
        (e) => e.type === "effect.failed" && e.payload.effect === "github.publish_check",
      ),
    "the expired gate check to be recorded",
  );
  const failures = detail.events.filter(
    (e) => e.type === "effect.failed" && e.payload.effect === "github.publish_check",
  );
  expect(failures).toMatchObject([
    { payload: { runId: run.id, retryable: false, idempotencyKey: `${run.id}:implement:1:pass1` } },
  ]);
  expect(trial.h.forge.checks).toHaveLength(0);
}, 90_000);

async function rejectionTrial(provider: ReturnType<typeof forgeEffects>) {
  const trial = await recovery(provider, {
    manualClock: true,
    steppedWall: true,
    files: {
      "factory.yaml": `# Synthetic fixture for GitHub intake rejection delivery.
apiVersion: factory/v1beta1
kind: Factory
metadata: { name: acme }
spec:
  intake:
    sources:
      - id: issues
        type: github.issue_labeled
        filter: { label: factory, repos: [${SLUG}] }
        admission: { on_rejected: notify_requester }
        workflow: acme.remote
  pools:
    workers: { providers: [{ type: local, isolation: direct }] }
  routing: [{ default: workers }]
  defaults: { runner: default, harness: claude-code }
`,
    },
  });
  r = trial;
  await trial.initialize();
  return trial;
}

function rejectedIssue(trial: Recovery) {
  return trial.h.forge.issue({
    title: "Outsider requests an attempt",
    body: "Synthetic issue",
    actor: "outsider",
    label: "factory",
  });
}

function replyPath(trial: Recovery) {
  return join(trial.h.stateDir, "intake-replies-github.example.json");
}

function replyState(trial: Recovery) {
  return JSON.parse(readFileSync(replyPath(trial), "utf8")) as {
    pending: { deliveryId: string; failures: number }[];
    expired: { deliveryId: string; expiredAt: number }[];
  };
}

function lookups(trial: Recovery, number: number) {
  return trial.h.forge.requests.filter(
    (r) => r.method === "GET" && r.path.startsWith(`/repos/${SLUG}/issues/${number}/comments?`),
  ).length;
}

// A second issue scan means at least one full poll ran at the stepped time.
async function waitForPoll(trial: Recovery) {
  const scans = () =>
    trial.h.forge.requests.filter(
      (r) => r.method === "GET" && r.path.startsWith(`/repos/${SLUG}/issues?`),
    ).length;
  const start = scans();
  await trial.h.until(
    async () => scans(),
    (n) => n >= start + 2,
    "another intake poll",
    30_000,
  );
}

it("EXIT-R4: reuses a rejection comment GitHub commits during the restart hold", async () => {
  const provider = forgeEffects();
  const trial = await rejectionTrial(provider);
  const late = provider.hold("intake_rejection", "before commit");
  const issue = rejectedIssue(trial);
  await late.entered;
  await trial.crash();
  const before = lookups(trial, issue.number);
  expect(provider.count("intake_rejection")).toBe(0);

  await trial.restart();
  await trial.advanceWall(300_000);
  await trial.advanceAmbiguity(119_000);
  await waitForPoll(trial);
  const postedAt119 = provider.count("intake_rejection");
  const readsAt119 = lookups(trial, issue.number);
  await late.release();
  expect(trial.h.forge.comments.get(issue.number)).toHaveLength(1);
  expect(postedAt119).toBe(0);
  expect(readsAt119).toBe(before);

  await trial.advanceAmbiguity(120_000);
  await trial.h.until(
    async () => lookups(trial, issue.number),
    (n) => n > before,
    "marker lookup at 120 seconds",
    30_000,
  );
  await waitForPoll(trial);
  expect(provider.count("intake_rejection")).toBe(1);
}, 90_000);

it("posts a never-sent rejection at restart while an in-flight rejection waits for lookup", async () => {
  const provider = forgeEffects();
  const trial = await rejectionTrial(provider);
  const lost = provider.hold("intake_rejection", "before commit");
  const old = rejectedIssue(trial);
  await lost.entered;
  await trial.crash();
  lost.drop();
  const fresh = rejectedIssue(trial);
  await trial.restart();
  await trial.h.until(
    async () => trial.h.forge.comments.get(fresh.number)?.length,
    (n) => n === 1,
    "the first send at monotonic time zero",
    30_000,
  );
  expect(provider.count("intake_rejection")).toBe(1);
  await trial.advanceAmbiguity(120_000);
  await trial.h.until(
    async () => trial.h.forge.comments.get(old.number)?.length,
    (n) => n === 1,
    "redelivery after an empty marker lookup",
    30_000,
  );
  expect(provider.count("intake_rejection")).toBe(2);
  await waitForPoll(trial);
  expect(replyState(trial).pending).toEqual([]);
  const settledReads = lookups(trial, old.number) + lookups(trial, fresh.number);
  await trial.crash();
  await trial.restart();
  await trial.advanceAmbiguity(120_000);
  await waitForPoll(trial);
  expect(lookups(trial, old.number) + lookups(trial, fresh.number)).toBe(settledReads);
  expect(provider.count("intake_rejection")).toBe(2);
}, 90_000);

it("recovers a committed rejection comment when the intake reply is lost", async () => {
  const provider = forgeEffects();
  const trial = await rejectionTrial(provider);
  const lost = provider.hold("intake_rejection", "after commit");
  const issue = rejectedIssue(trial);
  await lost.committed;
  await trial.crash();
  lost.drop();
  expect(provider.count("intake_rejection")).toBe(1);
  const before = lookups(trial, issue.number);
  await trial.restart();
  await trial.advanceAmbiguity(120_000);
  await trial.h.until(
    async () => lookups(trial, issue.number),
    (n) => n > before,
    "the restarted intake looking up the old comment",
    30_000,
  );
  await waitForPoll(trial);
  expect(await trial.h.runs()).toHaveLength(0);
  expect(provider.count("intake_rejection")).toBe(1);
  expect(trial.h.forge.comments.get(issue.number)).toHaveLength(1);
  expect(replyState(trial).pending).toEqual([]);
}, 90_000);

it("backs off refused rejection replies and retires the delivery once after 24 hours", async () => {
  const provider = forgeEffects();
  let refusals = 0;
  const trial = await rejectionTrial({
    ...provider,
    intercept(next, forge) {
      return provider.intercept(async (url, init) => {
        if (init.method === "POST" && url.pathname.endsWith("/comments")) {
          refusals++;
          return Response.json({ message: "Synthetic locked issue" }, { status: 403 });
        }
        return next(url, init);
      }, forge);
    },
  });
  rejectedIssue(trial);
  await trial.h.until(
    async () => refusals,
    (n) => n === 1,
    "the first refusal",
    30_000,
  );
  await waitForPoll(trial);

  let elapsed = 0;
  for (const minutes of [2, 4, 8, 16, 32, 60, 60]) {
    const previous = refusals;
    const delay = minutes * 60_000;
    elapsed += delay;
    await trial.advanceWall(delay);
    await trial.advanceAmbiguity(elapsed - 1000);
    await waitForPoll(trial);
    expect(refusals).toBe(previous);
    elapsed += 1000;
    await trial.advanceWall(1000);
    await trial.advanceAmbiguity(elapsed);
    await trial.h.until(
      async () => replyState(trial).pending[0]?.failures,
      (n) => n === previous + 1,
      "the refusal and its next retry deadline to be saved",
      30_000,
    );
    expect(refusals).toBe(previous + 1);
  }

  const deliveryId = replyState(trial).pending[0]?.deliveryId;
  expect(deliveryId).toEqual(expect.any(String));
  const attempts = refusals;
  // Carry the original start time and the hour-long backoff across a restart.
  await trial.crash();
  await trial.restart();
  await trial.advanceAmbiguity(120_000);
  await waitForPoll(trial);
  expect(refusals).toBe(attempts);
  await trial.advanceWall(24 * 3_600_000 - elapsed);
  await waitForPoll(trial);
  expect(replyState(trial)).toMatchObject({ pending: [], expired: [{ deliveryId }] });
  await trial.crash();
  await trial.restart();
  await trial.advanceWall(24 * 3_600_000);
  await trial.advanceAmbiguity(24 * 3_600_000);
  await waitForPoll(trial);
  expect(refusals).toBe(attempts);
  expect(replyState(trial).expired).toHaveLength(1);
  const warnings = trial.h.procs
    .flatMap((proc) => proc.output().split("\n"))
    .filter((line) => line.includes("Could not notify the requester"));
  expect(warnings).toHaveLength(1);
  expect(warnings[0]).toContain(deliveryId);
}, 90_000);

it("preserves a legacy rejection reply's expiry across a second restart", async () => {
  const trial = await rejectionTrial(forgeEffects());
  await trial.crash();
  // The F99 checkpoint contained the notice alone, without a first-attempt timestamp.
  const deliveryId = "issue.legacy";
  const notice = {
    deliveryId,
    repo: SLUG,
    number: 1,
    url: `https://github.example/${SLUG}/issues/1`,
    reason: "requester_unknown",
  };
  writeFileSync(replyPath(trial), JSON.stringify([notice]), { mode: 0o600 });
  await trial.restart();
  await trial.advanceWall(23 * 3_600_000);
  await waitForPoll(trial);
  expect(replyState(trial).pending).toMatchObject([{ deliveryId }]);
  await trial.crash();
  await trial.restart();
  await trial.advanceWall(3_600_000);
  await waitForPoll(trial);
  expect(replyState(trial)).toMatchObject({ pending: [], expired: [{ deliveryId }] });
}, 90_000);
