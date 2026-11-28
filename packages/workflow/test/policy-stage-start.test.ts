/**
 * P2-F76: what an agent stage's start checks and records under the pinned team policy.
 *
 * - P2-R1 H4: a stage that names no model runs its harness's default, which the pinned policy
 *   must allow; the stage is refused before any attempt is offered.
 * - P2-R1 M5: a named profile whose `{{ }}` expression doesn't render to a profile's name blocks
 *   the stage `policy_denied`; it never runs with no profile in its place.
 * - P2-R1 L1: `stage.started` records the bundle pin of the profile it was given
 *   (`bundleDigest`, its `resources.arr.digest`), on an ordinary stage and a fanout's branch.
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

const profile = (name: string, spec: Record<string, unknown> = {}): FactoryDocument => ({
  file: `.factory/profiles/${name}.yaml`,
  data: {
    apiVersion: "factory/v1beta1",
    kind: "TaskProfile",
    metadata: { name },
    spec: { context: { budget_tokens: 1000 }, ...spec },
  },
});

const overlay = (spec: Record<string, unknown>): FactoryDocument => ({
  file: ".factory/workflows/web.yaml",
  data: {
    apiVersion: "factory/v1beta1",
    kind: "WorkflowTemplate",
    metadata: { name: "web.issue-to-pr", version: 1 },
    extends: "dev.issue-to-pr@1",
    spec,
  },
});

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

describe("a named profile that doesn't render (M5)", () => {
  it("blocks policy_denied, with no attempt, when the expression can't be rendered to a name", async () => {
    for (const [expression, why] of [
      // Triage's answer has no profile: the expression reads an absent value.
      ["{{ artifacts.triage.content.profile }}", "couldn't be rendered"],
      ["{{ 7 }}", "rendered 7, which isn't a profile's name"],
      ["{{ '' }}", "rendered an empty name"],
    ] as const) {
      const factory = await compile([
        profile("docs"),
        overlay({ stages: [{ id: "implement", profile: expression }] }),
      ]);
      const t = await setup({ factory });
      const runId = await t.submit({ workflow: "web.issue-to-pr" });
      await t.drain();
      const v = await t.view(runId);
      expect(v.current, expression).toMatchObject({ kind: "blocked", reason: "policy_denied" });
      expect(v.current.kind === "blocked" && v.current.stage?.id, expression).toBe("implement");
      const events = await t.events(runId);
      expect(lastDetail(events), expression).toContain(
        `Stage implement's task profile ${expression} ${why}`,
      );
      // No attempt of implement was offered or started.
      expect(
        agentStarts(events).some(
          (e) => e.type === "stage.started" && e.payload.stage.id === "implement",
        ),
        expression,
      ).toBe(false);
      expect(
        t.executor.requests.some((r) => r.stage.id === "implement"),
        expression,
      ).toBe(false);
    }
  });

  it("still gives the profile a template renders to", async () => {
    const factory = await compile([
      profile("docs"),
      overlay({ stages: [{ id: "implement", profile: "{{ 'docs' }}" }] }),
    ]);
    const t = await setup({ factory });
    await t.submit({ workflow: "web.issue-to-pr" });
    await t.drain();
    expect(t.executor.requests.find((r) => r.stage.id === "implement")?.profile?.name).toBe("docs");
  });
});

describe("the bundle pin on stage.started (L1)", () => {
  const PIN = `sha256:${"b".repeat(64)}`;
  const bundled = profile("bundled", {
    match: "true",
    resources: { arr: { agent: "acme/fixer", version: "1.2.0", digest: PIN } },
  });

  it("records the profile's ARR digest on an ordinary stage and on each fanout branch", async () => {
    const factory = await compile([bundled]);
    const t = await setup({ factory });
    const runId = await t.submit();
    await t.drain();
    const starts = agentStarts(await t.events(runId)).flatMap((e) =>
      e.type === "stage.started"
        ? [[e.payload.stage.id, e.payload.profile, e.payload.bundleDigest]]
        : [],
    );
    expect(starts).toEqual([
      ["triage", "bundled", PIN],
      ["implement", "bundled", PIN],
    ]);
    // The pin the request names is the same one.
    const pinned = factory.get("dev.issue-to-pr")?.profiles.bundled?.resources?.arr?.digest;
    expect(pinned).toBe(PIN);

    const fanout: FactoryDocument = {
      file: ".factory/workflows/fanout.yaml",
      data: {
        apiVersion: "factory/v1beta1",
        kind: "WorkflowTemplate",
        metadata: { name: "acme.fanout", version: 1 },
        spec: {
          artifacts: { change: { type: "git/change" } },
          stages: [
            {
              id: "generate",
              kind: "fanout",
              width: 2,
              select: { strategy: "best_by", by: "diff.lines" },
              stage: {
                kind: "agent",
                agent: "implementer",
                permissions: "workspace_write",
                outputs: ["change"],
              },
            },
          ],
        },
      },
    };
    const branched = await compile([bundled, fanout]);
    const b = await setup({ factory: branched, specsFrom: "acme.fanout" });
    const other = await b.submit({ workflow: "acme.fanout" });
    await b.drain();
    const branches = (await b.events(other)).flatMap((e) =>
      e.type === "stage.started" && e.payload.stage.branch !== undefined
        ? [[e.payload.stage.branch, e.payload.bundleDigest]]
        : [],
    );
    expect(branches).toEqual([
      ["b1", PIN],
      ["b2", PIN],
    ]);
  });

  it("records none for a profile with no bundle", async () => {
    const factory = await compile([profile("plain", { match: "true" })]);
    const t = await setup({ factory });
    const runId = await t.submit();
    await t.drain();
    expect(
      agentStarts(await t.events(runId)).map((e) =>
        e.type === "stage.started" ? e.payload.bundleDigest : "?",
      ),
    ).toEqual([undefined, undefined]);
  });
});
