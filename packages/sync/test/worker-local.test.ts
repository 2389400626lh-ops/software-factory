/**
 * The one-process path through the same interface (ADR-0014): `factory up` with the coordinator
 * holding the git proxy. The in-process worker's `gitProxy` is the executor's; the report is
 * checked against the frozen session's push records exactly as a remote worker's is, and no
 * upload receipts are needed (it writes the coordinator's own blob store).
 */
import type { BlobStore, GitProxy } from "@agentrail/workflow";
import { expect, it } from "vitest";
import { START, setup } from "../../workflow/test/fixture.ts";
import { fakeGitProxy } from "./worker-fakes.ts";
import { agent, factoryWith } from "./worker-harness.ts";

it("runs an attempt in-process on a coordinator-held git session, checked by its push records", async () => {
  const clock = { now: START };
  const git = fakeGitProxy(clock);
  const late: { proxy?: GitProxy; blobs?: BlobStore } = {};
  const executor = agent(
    git,
    () => late.proxy as GitProxy,
    () => late.blobs as BlobStore,
  );
  const t = await setup({
    factory: await factoryWith(),
    clock,
    scheduler: {
      executor,
      access: {
        git: {
          proxy: git.proxy,
          credential: async () => ({
            ok: true,
            value: { token: "test-token-forge", expiresAt: clock.now + 3_600_000 },
          }),
          reach: () => "loopback",
        },
      },
    },
  });
  // The composition root binds the executor's proxy to the in-process worker's, late.
  const local = t.scheduler.localWorker;
  if (!local) throw new Error("no in-process worker");
  late.proxy = local.gitProxy;
  late.blobs = t.blobs;
  const runId = await t.submit({
    workflow: "acme.implement",
    dedupeKey: "local-1",
    source: { type: "github.issue", externalId: "#1", deliveryId: "local-1" },
  });
  await t.drain();
  const v = await t.view(runId);
  expect(v.status).toBe("succeeded");
  const session = git.sessions()[0];
  expect(session?.request.pushRefs).toEqual([`refs/heads/factory/${runId}/implement`]);
  // Frozen before the snapshot, closed once the report was recorded; the snapshot is kept.
  expect(session?.frozen).toBe(true);
  expect(session?.closed).toBe(true);
  const head = v.artifacts.change?.git?.commit;
  const accepted = await t.scheduler.workers.acceptedHead(
    runId,
    `refs/heads/factory/${runId}/implement`,
  );
  expect(accepted).toMatchObject({ sha: head, sessionId: session?.id });
  expect((await t.checkLog()).matches).toBe(true);
});
