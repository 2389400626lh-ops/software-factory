/**
 * `wireAdmission` (P2-40a): the compile `factory up` hands the coordinator, so it compiles
 * `.factory/` again under the team policy the engine reads.
 */
import { join } from "node:path";
import { defaultHarnessModel } from "@agentrail/agent-stage";
import { digestOf, readFactoryDir } from "@agentrail/workflow";
import { afterEach, describe, expect, it } from "vitest";
import { runAsync } from "../src/main.ts";
import { wireAdmission } from "../src/up-admission.ts";
import { agentLoader, EFFECTOR_SHAPES } from "../src/up-agents.ts";
import { BUN_REPO, type TempRepo, tempRepo } from "./repos.ts";

const repos: TempRepo[] = [];
afterEach(() => {
  for (const repo of repos.splice(0)) repo.dispose();
});

describe("wireAdmission", () => {
  it("compiles factory up's documents under the team policy it is given", async () => {
    const repo = tempRepo(BUN_REPO);
    repos.push(repo);
    const out = await runAsync(["init", "--no-editor"], {
      cwd: repo.dir,
      remoteUrl: () => undefined,
    });
    if (out.code !== 0) throw new Error(out.stdout + out.stderr);
    const dir = join(repo.dir, ".factory");
    const docs = readFactoryDir(dir);
    if (!docs.ok) throw new Error(JSON.stringify(docs.error));
    const { compile } = wireAdmission({
      documents: docs.value,
      loadAgent: agentLoader(dir),
      effectors: EFFECTOR_SHAPES.map((e) => e.name),
    });
    const policy = {
      apiVersion: "factory/v1beta1" as const,
      kind: "TeamPolicy" as const,
      spec: {
        floors: { gates: [{ kind: "llm_judge" as const, enforcement: "soft_mandatory" as const }] },
      },
    };
    const pinned = await compile({ version: 3, digest: digestOf(policy), policy });
    if (!pinned.ok) throw new Error(JSON.stringify(pinned.error));
    const workflow = pinned.value.get("dev.issue-to-pr");
    expect(workflow?.teamPolicy).toEqual({ version: 3, digest: digestOf(policy) });
    expect(workflow?.budgets).toMatchObject({ daily: { max_cost_usd: 50 } });
    // Version 0 compiles as factory up did at start: no pin.
    const none = await compile({ version: 0 });
    expect(none.ok && none.value.get("dev.issue-to-pr")?.teamPolicy).toBeUndefined();
    // A policy the repository can't meet is refused, with the place.
    const refused = await compile({
      version: 4,
      digest: digestOf({ ...policy, spec: { allow: { harnesses: ["codex"] } } }),
      policy: { ...policy, spec: { allow: { harnesses: ["codex"] } } },
    });
    expect(refused.ok).toBe(false);
  });

  it("checks the model a stage naming none runs: its harness's default, from the registry (P2-R1 H4)", async () => {
    const repo = tempRepo(BUN_REPO);
    repos.push(repo);
    const out = await runAsync(["init", "--no-editor"], {
      cwd: repo.dir,
      remoteUrl: () => undefined,
    });
    if (out.code !== 0) throw new Error(out.stdout + out.stderr);
    const dir = join(repo.dir, ".factory");
    const docs = readFactoryDir(dir);
    if (!docs.ok) throw new Error(JSON.stringify(docs.error));
    const { compile } = wireAdmission({
      documents: docs.value,
      loadAgent: agentLoader(dir),
      effectors: EFFECTOR_SHAPES.map((e) => e.name),
    });
    const under = (spec: Record<string, unknown>) => {
      const policy = { apiVersion: "factory/v1beta1" as const, kind: "TeamPolicy" as const, spec };
      return compile({ version: 2, digest: digestOf(policy), policy: policy as never });
    };
    // claude-code's default is an Anthropic model: an OpenAI-only policy refuses it.
    const refused = await under({ allow: { providers: ["openai"] } });
    expect(refused.ok).toBe(false);
    if (!refused.ok)
      expect(refused.error.map((e) => e.message)).toContain(
        `stage triage names no model, so it runs harness claude-code's default: model ${defaultHarnessModel("claude-code")} isn't allowed by team policy v2 (it allows providers openai)`,
      );
    // Allowed, the default is pinned for the stage start.
    const allowed = await under({ allow: { providers: ["anthropic", "openai"] } });
    if (!allowed.ok) throw new Error(JSON.stringify(allowed.error));
    expect(allowed.value.get("dev.issue-to-pr")?.harnessModels).toEqual({
      "claude-code": defaultHarnessModel("claude-code"),
    });
  });
});
