import { execFileSync } from "node:child_process";
import { copyFile, mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { addPack, verifyPacks } from "@agentrail/config";
import { compileFactory, hashBytes, readFactoryDir } from "@agentrail/workflow";
import { expect, it } from "vitest";

const root = fileURLToPath(new URL("../../../", import.meta.url));

it("installs the pinned meta pack and compiles the exact example with an independent approval", async () => {
  const repo = await mkdtemp(join(tmpdir(), "sf-p4-14-"));
  try {
    const factory = join(repo, ".factory");
    await mkdir(join(factory, "runners"), { recursive: true });
    await copyFile(
      join(root, "examples/runners/default.yaml"),
      join(factory, "runners/default.yaml"),
    );
    const installed = await addPack(repo, join(root, "packs/meta"), async (staged) => {
      const docs = readFactoryDir(staged);
      if (!docs.ok) throw Error(JSON.stringify(docs.error));
      const compiled = await compileFactory(
        [
          ...docs.value,
          {
            file: "fixture:pool",
            data: {
              apiVersion: "factory/v1beta1",
              kind: "Pool",
              metadata: { name: "local" },
              spec: {
                providers: [{ type: "docker", isolation: "container" }],
                max_concurrent_runs: 1,
              },
            },
          },
        ],
        {
          builtins: false,
          effectors: ["github.open_pull_request", "github.merge_pull_request"],
          loadAgent(name) {
            return {
              ok: true,
              value: {
                meta: { name, description: "Test planner" },
                instructions: "Plan",
                digest: hashBytes("agent"),
              },
            };
          },
        },
      );
      if (!compiled.ok) throw Error(JSON.stringify(compiled.error));
      const flow = compiled.value.get("meta.improve", 1);
      expect(flow?.definition.spec.autonomy).toBeUndefined();
      expect(flow?.approvals.factory_owners).toMatchObject({
        approvers: { resolver: "codeowners" },
        exclude: expect.arrayContaining(["contributor", "agent", "last_pusher"]),
        binds_to: ["proposal", "eval_report"],
      });
      expect(flow?.definition.spec.stages.map((s) => s.id)).toEqual([
        "mine",
        "propose",
        "evaluate",
        "publish",
        "approve",
        "apply",
        "watch",
      ]);
      expect(flow?.definition.spec.artifacts?.eval_report?.schema_digest).toBe(
        hashBytes(await readFile(join(staged, "skills/meta/schemas/eval-report.schema.json"))),
      );
    });
    if (!installed.ok) throw Error(installed.error);
    expect(await verifyPacks(repo)).toMatchObject({
      ok: true,
      value: { packs: [{ name: "meta", version: "1" }] },
    });
    expect(await readFile(join(factory, "workflows/meta.improve.yaml"), "utf8")).toBe(
      await readFile(join(root, "examples/workflows/meta.improve.yaml"), "utf8"),
    );
  } finally {
    await rm(repo, { recursive: true, force: true });
  }
});

// Run the package-local contract scenarios under the same runtime as this runner.
// The lead owns the evals barrel. No private implementation imports cross workspaces.
it("exercises mining, verifier, replay, owner approval and rollout for all three proposal types", () => {
  execFileSync(process.execPath, [join(root, "packages/evals/src/meta/test/acceptance.ts")], {
    cwd: root,
    stdio: "pipe",
  });
}, 60_000);
