import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { createMetaStageEvaluator } from "@agentrail/evals";
import { memoryBlobStore } from "@agentrail/workflow";
import { expect, it } from "vitest";
import { start } from "./stack.ts";
import { install } from "./workspace.ts";

it("exercises the recorded meta mining, sealed replay, independent merge and revert adapters", () => {
  const root = fileURLToPath(new URL("../../../../", import.meta.url));
  execFileSync(process.execPath, ["packages/evals/src/meta/test/acceptance.ts"], {
    cwd: root,
    stdio: "pipe",
  });
}, 60000);

it("records the installed meta workflow's admission outcome before its first proposal", async () => {
  const workspace = await install();
  const stack = await start({
    ...workspace,
    blobs: memoryBlobStore(),
    clock: { now: Date.UTC(2026, 11, 1) },
    output: () => undefined,
    domains: {
      extra: [
        createMetaStageEvaluator({
          mining: async () => [[], new Map(), { from: "2026-11-01", to: "2026-12-01" }],
          replay: async () => {
            throw Error("No proposal was admitted");
          },
        }),
      ],
    },
    effectors: [],
  });
  try {
    const id = await stack.submit("meta.improve");
    await stack.scheduler.drain();
    const run = await stack.engine.view(id);
    // The initial ledger gate has no git change. Keep the release blocker observable until
    // the engine supports gate-produced artifacts. No proposal may escape this state.
    expect(run?.current).toMatchObject({
      kind: "blocked",
      reason: "policy_denied",
      stage: { id: "mine" },
    });
    const transitions = (await stack.history()).filter(
      (e) => e.type === "run.status_changed" && e.stream === "run:" + id,
    );
    expect(JSON.stringify(transitions)).toContain("Gate stage mine has no change to check.");
    expect(Object.keys(run?.effects ?? {})).toHaveLength(0);
  } finally {
    await stack.close();
    await workspace.close();
  }
});
