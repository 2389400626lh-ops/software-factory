import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { approvalPolicies } from "@agentrail/approvals";
import { createAutonomyOutcomeJournal } from "@agentrail/broker";
import { autonomyScopeKey, type DecisionAuthoritySnapshot } from "@agentrail/contracts";
import type { AutonomyPolicy } from "@agentrail/ledger";
import { createPhase4Client } from "@agentrail/sdk";
import {
  coreSource,
  createApp,
  createAutonomySubmissionAuthority,
  createBrokerSubmissionFence,
  createPhase4Authority,
} from "@agentrail/server";
import { openSqlite } from "@agentrail/store";
import {
  compileFactory,
  createCoordinator,
  createScheduler,
  digestOf as digest,
  type EffectResult,
  type FactoryDocument,
  hashBytes,
  memoryBlobStore,
  SIMULATED,
  scriptedEffectors,
  scriptedExecutor,
  scriptedGates,
  scriptedObserver,
  simpleBudgetPolicy,
  workflowEngine,
} from "@agentrail/workflow";
import { expect, it } from "vitest";
import { sqlite } from "./workspace.ts";

it("fences an auto-approved effect when a kill switch fires before submission and reopens one same-hash human approval", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sf-p4-16-autonomy-"));

  const store = await openSqlite(sqlite, join(dir, "store.db"));
  const brokerStore = await openSqlite(sqlite, join(dir, "broker.db"));
  try {
    const workflowName = "earned.e2e";
    const effectName = "github.merge_pull_request";
    const policy: AutonomyPolicy = {
      floor: {
        min_runs: 1,
        human_agreement: { comparator: ">=", value: 1 },
        reverts_14d: 0,
        false_positives: 0,
        high_findings: 0,
        audit_sample: 1,
        audit_backlog_max_age: "7d",
        audit_backlog_max_count: 10,
        demote_on: ["revert", "incident", "failed_audit", "policy_tightening", "audit_backlog"],
      },
      settings: {
        scope: { tiers: ["low"] },
        mode: "auto",
        promote_when: { min_runs: 1, human_agreement: ">=1", reverts_14d: 0 },
        audit_sample: 1,
        demote_on: ["revert", "incident", "failed_audit", "policy_tightening", "audit_backlog"],
      },
      workflow: workflowName,
      authorityNodes: ["coord-1"],
      scope: {
        tenantId: "tenant-a",
        teamId: "team-a",
        action: effectName,
        riskTier: "low",
        taskClass: "bugfix",
        policyDigest: digest("policy"),
      },
      behavior: {
        template: digest("template"),
        agents: {},
        profiles: {},
        gates: {},
        stages: {},
        rubrics: {},
        contextRecords: {},
      },
    };
    const scopeKey = autonomyScopeKey(policy.scope, policy.behavior, digest);
    const setup = createPhase4Authority([policy], digest, ["coord-1"]);
    const blobs = memoryBlobStore();
    const effectors = scriptedEffectors({});
    const docs: FactoryDocument[] = [
      {
        file: ".factory/factory.yaml",
        data: {
          apiVersion: "factory/v1beta1",
          kind: "Factory",
          metadata: { name: "acme" },
          spec: {
            intake: {
              sources: [
                {
                  id: "issues",
                  type: "github.issue",
                  filter: { label: "factory" },
                  workflow: workflowName,
                },
              ],
            },
            pools: {
              local: {
                providers: [{ type: "docker", isolation: "container" }],
                max_concurrent_runs: 2,
              },
            },
            routing: [{ default: "local" }],
            defaults: { runner: "default", harness: "claude-code" },
          },
        },
      },
      {
        file: ".factory/runners/default.yaml",
        data: {
          apiVersion: "factory/v1beta1",
          kind: "Runner",
          metadata: { name: "default" },
          spec: { environment: { image: "node:24" }, verify_commands: { test: "bun test" } },
        },
      },
      {
        file: ".factory/workflows/earned.yaml",
        data: {
          apiVersion: "factory/v1beta1",
          kind: "WorkflowTemplate",
          metadata: { name: workflowName, version: 1 },
          spec: {
            autonomy: { mode: "auto", scope: { tiers: ["low"] } },
            artifacts: { triage: { type: "factory/triage" }, change: { type: "git/change" } },
            stages: [
              { id: "triage", kind: "agent", outputs: ["triage"] },
              { id: "dev", kind: "agent", outputs: ["change"] },
              { id: "review", kind: "approval", policy: "review" },
              { id: "apply", kind: "effect", effector: effectName, input: "change" },
            ],
            approvals: {
              review: {
                binds_to: ["change", "triage"],
                approvers: { static: [`user:${SIMULATED.reviewer.id}`] },
              },
            },
          },
        },
      },
    ];
    const compiled = await compileFactory(docs, {
      loadAgent: (name) => ({
        ok: true,
        value: {
          meta: { name, description: name },
          instructions: name,
          digest: hashBytes(`agent:${name}`),
        },
      }),
    });
    if (!compiled.ok) throw Error(JSON.stringify(compiled.error));

    const now = 1_700_000_000_000;
    const wf = workflowEngine({
      store,
      node: "coord-1",
      blobs,
      approvals: approvalPolicies(),
      budget: simpleBudgetPolicy(),
      effectors,
      identity: {
        owner: SIMULATED.owner,
        agent: SIMULATED.agent,
        overrideActors: [SIMULATED.owner],
      },
      describeChange: async () => ({
        paths: ["src/app.ts"],
        linesChanged: 4,
        filesChanged: 1,
      }),
      clock: () => now,
      domains: setup.domains,
      autonomyProjections: setup.scopeProjections,
    });

    const authority = setup.bind({
      handle: (cmd) => wf.core.handle(cmd),
      underAuthority: wf.core.retentionTransaction,
    });

    const { controls } = authority;
    const settleOnce = createAutonomyOutcomeJournal<EffectResult>(brokerStore, async () => ({
      accepted: false,
    }));
    let switchedBeforeSubmit = false;
    let armed = false;
    const withAuthority = createAutonomySubmissionAuthority<EffectResult>(
      setup.catalog,
      controls,
      async (tx, req) => {
        const raw = await tx.get("projection", JSON.stringify(["run", `run:${req.runId}`]));
        if (!raw) throw Error("missing run");
        const run = JSON.parse(raw) as NonNullable<Awaited<ReturnType<typeof wf.view>>>;
        const approval = Object.values(run.approvals).find((a) => a.approvalId === req.approvalId);
        return {
          riskTier: run.risk?.tier ?? "low",
          bindings: approval?.bindsTo ?? [],
          accept: async () => {
            const eff = effectors.find((e) => e.name === req.effect);
            if (!eff) throw Error("missing effector");
            return eff.apply(
              {
                runId: req.runId,
                stage: req.stage,
                effect: req.effect,
                idempotencyKey: req.idempotencyKey,
                workItem: run.workItem,
                params: {},
              },
              new AbortController().signal,
            );
          },
        };
      },
    );
    const brokerFence = createBrokerSubmissionFence({
      store,
      settleOnce,
      withAuthority,
    });
    const submissionFence = {
      async submit(
        req: Parameters<typeof brokerFence.submit>[0],
        signal: AbortSignal,
      ): ReturnType<typeof brokerFence.submit> {
        if (armed && !switchedBeforeSubmit) {
          switchedBeforeSubmit = true;
          // Fire the authenticated team workflow kill switch AFTER auto-approval and BEFORE submission.
          const response = await http("/api/v0/operator/switch", {
            enabled: true,
            target: {
              kind: "workflow",
              tenantId: "tenant-a",
              teamId: "team-a",
              workflow: workflowName,
            },
            expectedGeneration: 0,
            reason: "Witnessed fixture drill",
          });
          const receipt = (await response.json()) as {
            eventId: string;
            generation: number;
            enabled: boolean;
          };
          expect(response.status).toBe(200);
          expect(receipt.generation).toBe(1);
          expect(receipt.enabled).toBe(true);
          const events = await wf.core.history();
          expect(events.find((e) => e.id === receipt.eventId)?.type).toBe(
            "autonomy.switch_changed",
          );
        }
        return brokerFence.submit(req, signal);
      },
    };

    const scheduler = createScheduler({
      engine: wf,
      executor: scriptedExecutor({ blobs }),
      gates: scriptedGates({ blobs }),
      effectors,
      observer: scriptedObserver(),
      resolveRepo: async () => ({
        ok: true,
        value: {
          cloneUrl: "https://github.example/acme/app.git",
          baseRef: "main",
          baseSha: "a".repeat(40),
        },
      }),
      workerId: "w-1",
      onError: (e) => {
        throw e;
      },
      authoritySnapshot: async (): Promise<DecisionAuthoritySnapshot> =>
        controls.withScope(scopeKey, async (view) => ({
          ...view.fence,
          shadowPrediction: { wouldAutoApprove: view.fence.mode === "auto", vetoes: [] },
        })),
      submissionFence,
    });

    const coordinator = createCoordinator({
      engine: wf,
      factory: compiled.value,
      estimator: {
        estimate: () => ({
          usd: { low: 1, expected: 1, high: 1 },
          minutes: { low: 1, expected: 1, high: 1 },
          basis: { kind: "prices", note: "fixture" },
          byStage: [],
        }),
      },
      scheduler,
      auditAdmission: {
        auditKeyId: "test-key-e2e",
        key: new TextEncoder().encode("test-token-e2e-audit"),
        resolve: () => ({
          tenantId: "tenant-a",
          teamId: "team-a",
          workItemLineage: "issue-e2e-1",
          scopeKey,
          rate: 1,
        }),
      },
    });

    const request = {
      source: {
        type: "github.issue",
        externalId: "acme/app#99",
        url: "https://github.example/acme/app/issues/99",
        deliveryId: "d-e2e-1",
      },
      title: "Fix latency regression",
      body: "Small low-risk fix.",
      requester: SIMULATED.requester,
      repo: "acme/app",
      labels: ["factory"],
      dedupeKey: "acme/app#99",
      workflow: workflowName,
    };
    const source = await coreSource(store, { pollMs: 0, readOnly: true });
    const app = createApp({
      source,
      version: "fixture",
      me: SIMULATED.reviewer,
      port: () => 7347,
      coordinator,
      autonomy: {
        controls,
        tenantId: "tenant-a",
        teamId: "team-a",
        views: { team: { tenantId: "tenant-a", teamId: "team-a" }, authority },
      },
    });
    const http = async (path: string, body?: unknown) => {
      await source.sync();
      return app.fetch(
        new Request("http://127.0.0.1:7347" + path, {
          method: body ? "POST" : "GET",
          headers: {
            host: "127.0.0.1:7347",
            origin: "http://127.0.0.1:7347",
            "content-type": "application/json",
          },
          ...(body !== undefined && { body: JSON.stringify(body) }),
        }),
      );
    };
    const promote = async (mode: "auto" | "shadow") => {
      const state = (await authority.read(scopeKey, false))!.status;
      const res = await http(`/api/v0/operator/autonomy/${scopeKey}/promote`, {
        mode,
        expectedFence: state.fence,
        cohortDigest: state.promotion.cohort?.cohortDigest,
      });
      expect(res.status, await res.text()).toBe(200);
    };
    await promote("shadow");
    const prior = await coordinator.submitWorkItem({
      ...request,
      dedupeKey: "prior",
      source: { ...request.source, externalId: "prior", deliveryId: "prior" },
    });
    if (!prior.ok) throw Error(prior.error.message);
    await scheduler.drain();
    const priorApproval = Object.values((await wf.view(prior.value.runId))!.approvals)[0]!;
    const reject = await http(`/api/v0/runs/${prior.value.runId}/actions`, {
      kind: "decide",
      approvalId: priorApproval.approvalId,
      bindsTo: priorApproval.bindsTo,
      decision: "reject",
      comment: "Independent review",
    });
    expect(reject.status, await reject.text()).toBe(202);
    await promote("auto");
    const sampled = await coordinator.submitWorkItem({
      ...request,
      dedupeKey: "applied-sample",
      source: { ...request.source, externalId: "sample", deliveryId: "sample" },
    });
    if (!sampled.ok) throw Error(sampled.error.message);
    await scheduler.drain();
    expect((await wf.view(sampled.value.runId))?.status).toBe("succeeded");
    expect((await authority.read(scopeKey, false))?.audits.map((a) => a.runId)).toEqual([
      sampled.value.runId,
    ]);
    armed = true;
    const submitted = await coordinator.submitWorkItem(request);
    if (!submitted.ok) throw Error(submitted.error.message);
    const runId = submitted.value.runId;

    await scheduler.drain();

    // Kill switch fired before submission: 0 downstream mutations, 1 effect.fenced, 1 same-hash human fallback.
    expect(switchedBeforeSubmit).toBe(true);
    expect(
      effectors.calls.filter((c) => c.effect === effectName && c.runId === runId),
    ).toHaveLength(0);
    const viewBeforeHuman = await wf.view(runId);
    const runEvents = (await store.transaction((tx) => tx.history())).filter(
      (e) => e.stream === `run:${runId}`,
    );
    expect(viewBeforeHuman?.status).toBe("awaiting_approval");
    expect(runEvents.filter((e) => e.type === "effect.fenced")).toHaveLength(1);
    const autoApproved = runEvents.find((e) => e.type === "approval.auto_approved");
    const autoPayload = autoApproved?.payload as { approvalId: string; bindsTo: unknown[] };
    const reopened = runEvents.filter(
      (e) =>
        e.type === "approval.requested" &&
        (e.payload as { reopensFencedApprovalId?: string }).reopensFencedApprovalId ===
          autoPayload.approvalId,
    );
    expect(reopened).toHaveLength(1);
    const fallback = reopened[0]!.payload as {
      approvalId: string;
      bindsTo: { name: string; hash: string }[];
    };
    expect(fallback.bindsTo).toEqual(autoPayload.bindsTo);

    // Human approves the exact same binding -> effector executes once and run succeeds.
    const decided = await http(`/api/v0/runs/${runId}/actions`, {
      kind: "decide",
      approvalId: fallback.approvalId,
      decision: "approve",
      bindsTo: fallback.bindsTo,
    });
    expect(decided.status, await decided.text()).toBe(202);

    await scheduler.drain();
    expect(
      effectors.calls.filter((c) => c.effect === effectName && c.runId === runId),
    ).toHaveLength(1);
    expect((await wf.view(runId))?.status).toBe("succeeded");
    const state = await authority.read(scopeKey, true);
    expect(state?.status).toMatchObject({
      workflowSwitchActive: true,
      fence: { mode: "approve", teamSwitchGen: 1 },
    });
    const sdk = createPhase4Client((path) => http(path));
    expect(await sdk.status(scopeKey)).toMatchObject({
      ok: true,
      value: { workflowSwitchActive: true, fence: { mode: "approve", teamSwitchGen: 1 } },
    });
    expect(await sdk.auditInbox(scopeKey)).toMatchObject({
      ok: true,
      value: { entries: [{ runId: sampled.value.runId }] },
    });
    const replay = await wf.core.replay();
    expect(replay.matches).toBe(true);
    const scopeProjection = "autonomy:" + scopeKey;
    expect(replay.rebuilt[scopeProjection]).toEqual(
      ((await wf.core.projections("")) as Record<string, unknown>)[scopeProjection],
    );
    expect(replay.rebuilt[scopeProjection]).toMatchObject({
      audits: Object.fromEntries(state!.audits.map((a) => [a.auditId, a])),
    });
    expect((replay.rebuilt.run as Record<string, unknown>)[`run:${runId}`]).toMatchObject({
      effects: (await wf.view(runId))!.effects,
      approvals: (await wf.view(runId))!.approvals,
    });
    await source.close();
  } finally {
    await brokerStore.close();
    await store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
