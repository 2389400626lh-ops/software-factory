import { afterEach, expect, it } from "vitest";
import { finding } from "./exit-recovery/finding.ts";
import { forgeEffects } from "./exit-recovery/forge.ts";
import { type Recovery, recovery, WORKFLOW } from "./exit-recovery/scenario.ts";
import { SLUG } from "./serve-workers/support.ts";

let r: Recovery | undefined;
afterEach(async () => {
  await r?.close();
  r = undefined;
});

finding(
  "EXIT-R3: republishes a refused check run after the PR receipt and restart",
  async () => {
    const provider = forgeEffects();
    const workflow =
      WORKFLOW.replace("outputs: [change]", "outputs: [change]\n      gates: [fixture_policy]") +
      '  gates:\n    fixture_policy: { kind: policy, enforcement: hard_mandatory, pass_when: "true" }\n';
    const trial = await recovery(provider, { files: { "workflows/acme.yaml": workflow } });
    r = trial;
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
    expect(trial.h.forge.checks).toHaveLength(1);
  },
  90_000,
);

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
