/**
 * P2-F76: what an agent stage's start checks and records under the pinned team policy.
 *
 * - P2-R1 H4: a stage that names no model runs its harness's default, which the pinned policy
 *   must allow; the stage is refused before any attempt is offered.
 */
import type { FactoryEvent } from "@agentrail/contracts";
import { describe, expect, it } from "vitest";
import {
  type CompiledFactory,
  type CompiledWorkflow,
  compileFactory,
  configDigestOf,
  type FactoryDocument,
  type RunConfig,
} from "../src/index.ts";
import { factoryYaml, loadAgent, runnerYaml, setup } from "./fixture.ts";

async function compile(docs: FactoryDocument[] = []) {
  const result = await compileFactory([factoryYaml(), runnerYaml, ...docs], { loadAgent });
  if (!result.ok) throw new Error(JSON.stringify(result.error, null, 2));
  return result.value;
}

/** A factory whose one workflow's config is `patch`ed after compile (what compile can't make). */
function patched(
  factory: CompiledFactory,
  name: string,
  patch: Partial<RunConfig>,
): CompiledFactory {
  const base = factory.get(name) as CompiledWorkflow;
  const { configDigest: _old, ...config } = { ...base, ...patch };
  const workflow: CompiledWorkflow = { ...config, configDigest: configDigestOf(config) };
  return {
    workflows: [workflow],
    intake: factory.intake,
    get: (n) => (n === name ? workflow : undefined),
  };
}

const lastDetail = (events: FactoryEvent[]) => {
  const last = events.filter((e) => e.type === "run.status_changed").at(-1);
  return last?.type === "run.status_changed" ? last.payload.detail : undefined;
};

const agentStarts = (events: FactoryEvent[]) =>
  events.filter((e) => e.type === "stage.started" && e.payload.kind === "agent");

describe("the model a stage runs is checked when it starts (H4)", () => {
  it("refuses a stage whose harness's default model the pinned policy doesn't allow", async () => {
    const base = await compile();
    const pin = { version: 9, digest: `sha256:${"9".repeat(64)}` };
    for (const [harnessModels, why] of [
      [
        { "claude-code": "anthropic/claude-sonnet-5-5" },
        "Stage triage names no model, so it runs harness claude-code's default: model anthropic/claude-sonnet-5-5 isn't allowed by team policy v9 (it allows providers openai).",
      ],
      [
        undefined,
        "Stage triage names no model, and the default model of harness claude-code isn't in its pinned config, so team policy v9's allowed models (providers openai) can't be checked.",
      ],
    ] as const) {
      const factory = patched(base, "dev.issue-to-pr", {
        teamPolicy: pin,
        policy: { allow: { providers: ["openai"] } },
        ...(harnessModels === undefined ? {} : { harnessModels }),
      });
      const t = await setup({ factory });
      const runId = await t.submit();
      await t.drain();
      const v = await t.view(runId);
      expect(v.current).toMatchObject({ kind: "blocked", reason: "policy_denied" });
      const events = await t.events(runId);
      expect(lastDetail(events)).toBe(why);
      // Refused before any attempt was offered: no start, no lease, no request.
      expect(agentStarts(events)).toEqual([]);
      expect(events.some((e) => e.type === "lease.granted")).toBe(false);
      expect(t.executor.requests).toEqual([]);
    }
  });

  it("starts the stage when the harness's default is allowed", async () => {
    const base = await compile();
    const factory = patched(base, "dev.issue-to-pr", {
      teamPolicy: { version: 9, digest: `sha256:${"9".repeat(64)}` },
      policy: { allow: { providers: ["anthropic", "openai"] } },
      harnessModels: { "claude-code": "anthropic/claude-sonnet-5-5" },
    });
    const t = await setup({ factory });
    const runId = await t.submit();
    await t.drain();
    expect(agentStarts(await t.events(runId)).length).toBeGreaterThan(0);
  });
});
