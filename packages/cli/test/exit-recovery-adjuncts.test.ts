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

it("recovers a committed rejection comment when the intake reply is lost", async () => {
  const provider = forgeEffects();
  const trial = await recovery(provider, {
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
  const lost = provider.hold("intake_rejection", "after commit");
  const issue = trial.h.forge.issue({
    title: "Outsider requests an attempt",
    body: "Synthetic issue",
    actor: "outsider",
    label: "factory",
  });
  await lost.committed;
  await trial.crash();
  lost.drop();
  expect(provider.count("intake_rejection")).toBe(1);

  const firstReads = trial.h.forge.requests.filter(
    (request) =>
      request.method === "GET" &&
      request.path.startsWith(`/repos/${SLUG}/issues/${issue.number}/comments?`),
  ).length;
  await trial.restart();
  await trial.h.until(
    async () =>
      trial.h.forge.requests.filter(
        (request) =>
          request.method === "GET" &&
          request.path.startsWith(`/repos/${SLUG}/issues/${issue.number}/comments?`),
      ).length > firstReads,
    Boolean,
    "the restarted intake looking up the old comment",
    30_000,
  );
  expect(await trial.h.runs()).toHaveLength(0);
  expect(provider.count("intake_rejection")).toBe(1);
  expect(trial.h.forge.comments.get(issue.number)).toHaveLength(1);
}, 90_000);
