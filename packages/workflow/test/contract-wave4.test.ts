import {
  type BudgetBlock,
  type SpendScope,
  type TeamPolicy,
  validate,
  validateRef,
} from "@agentrail/contracts";
import type { Fence } from "@agentrail/core";
import { describe, expect, it } from "vitest";
import type {
  AgentStageRequest,
  AttemptContext,
  BudgetAdmissionInput,
  BudgetScope,
  GuidanceDelivery,
  LeaseRenewal,
  LiveGuidance,
  LiveSession,
  PathReservationRefusal,
  PreviewViewer,
  ProfileArchive,
  ResolvedProfileRef,
  Result,
  SpawnLimits,
  SpawnOrigin,
  TeamPolicyView,
  WorkerService,
} from "../src/index.ts";

/**
 * The Wave 4-0 additions to contract.ts (P2-00d; ADR-0019, ADR-0020) have no behaviour of their
 * own. These tests show each can be implemented as written, with complete fixtures, that the
 * values cross the JSON wire, and that the hand-written types agree with the schemas they mirror.
 */
const wire = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;
const fence = { stream: "run:r_1", holder: "alice-mbp", epoch: 1, generation: 1 } satisfies Fence;
const hash = (c: string) => `sha256:${c.repeat(64)}` as const;

describe("budget scopes", () => {
  it("BudgetScope and the schema's SpendScope are the same shape, team included", () => {
    const scopes: BudgetScope[] = [
      { kind: "workflow", name: "dev.issue-to-pr" },
      { kind: "group", id: "platform" },
      { kind: "factory" },
      { kind: "team" },
    ];
    const asSchema: SpendScope[] = scopes;
    const back: BudgetScope[] = asSchema;
    for (const scope of back)
      expect(validateRef("user.schema.json#/$defs/SpendScope", scope).ok).toBe(true);
  });

  it("an admission input carries the team budget and the overridden windows", () => {
    const input: BudgetAdmissionInput = {
      workflow: "dev.issue-to-pr",
      repo: "acme/web",
      groups: [],
      team: { monthly: { max_cost_usd: 2000 } },
      overridden: [{ scope: { kind: "team" }, window: "monthly" }],
      spend: [],
      reservations: [],
      expectedUsd: 4.2,
      now: Date.UTC(2026, 10, 27),
    };
    expect(wire(input)).toEqual(input);
    const block: BudgetBlock = {
      scope: { kind: "team" },
      window: "monthly",
      limitUsd: 2000,
      spentUsd: 1999,
      reservedUsd: 0,
      expectedUsd: 4.2,
    };
    expect(validateRef("user.schema.json#/$defs/BudgetBlock", block).ok).toBe(true);
  });

  it("a team policy view is version 0 with nothing else before the first set", () => {
    const none: TeamPolicyView = { version: 0 };
    const policy: TeamPolicy = { apiVersion: "factory/v1beta1", kind: "TeamPolicy", spec: {} };
    expect(validate("TeamPolicy", policy).ok).toBe(true);
    const set: TeamPolicyView = { version: 1, digest: hash("a"), policy };
    expect(wire([none, set])).toEqual([none, set]);
  });
});

describe("an attempt's request", () => {
  it("carries the resolved profile and the context, both optional", () => {
    const resources: ResolvedProfileRef = {
      profile: "bugfix-small",
      bundle: { agent: "acme/web-bugfix", version: "1.4.2", digest: hash("b") },
      skills: [
        { id: "acme/tdd", name: "tdd", version: "1.0.0", digest: hash("c"), extra: false },
        { id: "vetted/sql", name: "sql", version: "2.1.0", digest: hash("d"), extra: true },
      ],
      mcp: [{ server: "github", url: "https://gateway.factory.internal/mcp/github" }],
      archive: hash("e"),
    };
    const archive: ProfileArchive = {
      format: 1,
      profile: "bugfix-small",
      bundle: {
        agent: "acme/web-bugfix",
        version: "1.4.2",
        digest: hash("b"),
        files: [{ path: "bundle.yaml", contentBase64: "YWdlbnQ6IGFjbWUvd2ViLWJ1Z2ZpeAo=" }],
        prompts: [{ path: "prompts/system.md", text: "Fix the bug." }],
      },
      skills: [
        {
          id: "acme/tdd",
          name: "tdd",
          version: "1.0.0",
          digest: hash("c"),
          extra: false,
          files: [{ path: "SKILL.md", contentBase64: "LS0tCm5hbWU6IHRkZAotLS0K" }],
        },
      ],
    };
    const context: AttemptContext = {
      pack: {
        asOf: { position: 12 },
        budget: { tokens: 12000, used: 340 },
        items: [
          {
            tier: 3,
            source: "record",
            id: "conv_money_cents",
            title: "Money is integer cents",
            text: "Amounts are integers in the minor unit.",
            kind: "convention",
            revision: 1,
            by: { kind: "agent", runId: "r_0", harness: "claude-code" },
          },
        ],
        omittedCount: 0,
      },
      briefing: {
        repository: "acme/web",
        ownPaths: ["billing/**"],
        entries: [
          {
            holder: { kind: "run", runId: "r_2", branch: "b1" },
            paths: ["billing/export/**"],
            expiresAt: "2026-11-27T10:00:00.000Z",
            overlaps: true,
          },
        ],
      },
    };
    const extra: Pick<AgentStageRequest, "resources" | "context"> = { resources, context };
    expect(wire({ extra, archive })).toEqual({ extra, archive });
  });
});

describe("live sessions", () => {
  it("renewals carry guidance until it is reported, and a session hands it on", async () => {
    const guidance: LiveGuidance = {
      id: "g_01",
      message: "Keep the export button disabled for drafts.",
      from: { kind: "user", id: "priya.nair" },
      fromName: "Priya Nair",
      mode: "interrupt",
      at: "2026-11-27T09:04:00.000Z",
    };
    const renewal: LeaseRenewal = {
      leaseId: "r_1:implement:1:g1e1",
      expiresAt: 1,
      ttlMs: 60_000,
      guidance: [guidance],
    };
    expect(wire(renewal)).toEqual(renewal);
    const listeners = new Set<(g: LiveGuidance) => void>();
    const delivered: GuidanceDelivery[] = [];
    const session: LiveSession = {
      onGuidance(listener) {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      delivered: (d) => delivered.push(d),
    };
    const seen: string[] = [];
    const stop = session.onGuidance((g) => seen.push(g.id));
    for (const l of listeners) l(guidance);
    stop();
    session.delivered({ id: guidance.id, outcome: "interrupted" });
    expect(seen).toEqual(["g_01"]);
    expect(delivered).toEqual([{ id: "g_01", outcome: "interrupted" }]);
  });

  it("the worker service's new methods are optional, and a viewer answer is a value", async () => {
    const minimal: Pick<WorkerService, "previewViewer" | "sessionEvents"> = {};
    expect(minimal.previewViewer).toBeUndefined();
    const answer: Result<PreviewViewer, never> = {
      ok: true,
      value: { allowed: false, reason: "The run's preview closed with its lease." },
    };
    expect(wire(answer)).toEqual(answer);
    const viewer: Required<Pick<WorkerService, "previewViewer">> = {
      previewViewer: async (_worker, f, request) =>
        f.stream === fence.stream
          ? { ok: true, value: { allowed: true, principal: { kind: "user", id: "bob.dev" } } }
          : {
              ok: true,
              value: { allowed: false, reason: `${request.previewId} is not this lease's` },
            },
    };
    const got = await viewer.previewViewer("alice-mbp", fence, {
      previewId: "pv:r_1:implement:1:g1e1:3000",
      identity: { kind: "tailnet", login: "bob@example.com", id: "123" },
    });
    expect(got.ok && got.value.allowed).toBe(true);
  });
});

describe("path reservations and spawn", () => {
  it("a conflict names the other holder and the globs that meet", () => {
    const refusal: PathReservationRefusal = {
      code: "conflict",
      message: "billing/** is reserved by run r_2",
      conflicts: [
        {
          reservationId: "rsv_1",
          holder: { kind: "run", runId: "r_2" },
          expiresAt: "2026-11-27T10:00:00.000Z",
          paths: [{ mine: "billing/**", theirs: "billing/export/**" }],
        },
      ],
    };
    expect(wire(refusal)).toEqual(refusal);
  });

  it("a spawned child names its parent, its dependencies and its depth", () => {
    const limits: SpawnLimits = { maxChildren: 50, defaultChildren: 10, maxDepth: 3 };
    const origin: SpawnOrigin = {
      parentRunId: "r_7c10",
      parentWorkItemId: "w_7c10",
      stage: { id: "split", attempt: 1 },
      task: "api",
      riskFloor: "medium",
      dependsOn: ["w_9f3a01"],
      depth: 1,
    };
    expect(origin.depth).toBeLessThanOrEqual(limits.maxDepth);
    expect(wire(origin)).toEqual(origin);
  });
});
