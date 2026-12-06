// A separate coordinator process can stop after provider acceptance and before the
// outbox sees a response. All three stores are reopened by the recovery process.
import { appendFile, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { directoryBlobStore } from "@agentrail/verify";
import { readFactoryDir } from "@agentrail/workflow";
import { start } from "./stack.ts";
import { compile } from "./workspace.ts";

export async function openRecovery(repo: string, crash: boolean) {
  const tree = readFactoryDir(join(repo, ".factory"));
  if (!tree.ok) throw Error(JSON.stringify(tree.error));
  const factory = await compile(join(repo, ".factory"), [
    ...tree.value,
    {
      file: "recovery.yaml",
      data: {
        apiVersion: "factory/v1beta1",
        kind: "WorkflowTemplate",
        metadata: { name: "fixture.recovery", version: 1 },
        spec: {
          artifacts: { record: { type: "text/plain" } },
          stages: [
            { id: "prepare", kind: "agent", agent: "plan", outputs: ["record"] },
            { id: "send", kind: "effect", effector: "fixture.submit", input: "record" },
          ],
        },
      },
    },
  ]);
  if (!factory.ok) throw Error(JSON.stringify(factory.error));
  return start({
    repo,
    factory: factory.value,
    clock: { now: Date.UTC(2026, 11, 1) + (crash ? 0 : 600000) },
    blobs: directoryBlobStore(join(repo, "blobs")),
    output: () => undefined,
    domains: {},
    effectors: [
      {
        name: "fixture.submit",
        guarantee: "idempotent",
        requiresApproval: false,
        async apply(req) {
          const receipt = { runId: req.runId, key: req.idempotencyKey, hash: req.artifactHash };
          await appendFile(join(repo, "attempts"), JSON.stringify(receipt) + "\n");
          if (crash) {
            await writeFile(join(repo, "accepted"), JSON.stringify(receipt), { flag: "wx" });
            process.exit(42);
          }
          const previous = JSON.parse(await readFile(join(repo, "accepted"), "utf8"));
          if (previous.key !== receipt.key || previous.hash !== receipt.hash)
            throw Error("Changed submission");
          return { ok: true, result: previous };
        },
      },
    ],
  });
}
if (process.argv[2] === "--crash-at-accept") {
  const stack = await openRecovery(process.argv[3]!, true);
  try {
    await stack.submit("fixture.recovery");
    await stack.scheduler.drain();
  } finally {
    await stack.close();
  }
  throw Error("The coordinator missed the crash boundary");
}
