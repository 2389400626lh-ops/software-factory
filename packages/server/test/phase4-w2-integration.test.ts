import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { approvalPolicies } from "@agentrail/approvals";
import { createAutonomyOutcomeJournal } from "@agentrail/broker";
import {
  API_PREFIX,
  API_ROUTES,
  autonomyScopeKey,
  type DecisionAuthoritySnapshot,
  type InboxItem,
  type Role,
} from "@agentrail/contracts";
import { canonical, composeDomains, engine } from "@agentrail/core";
import type { DirectorySnapshot } from "@agentrail/directory";
import type { AutonomyPolicy } from "@agentrail/ledger";
import { REMOTE_ADDR_HEADER } from "@agentrail/net";
import { openSqlite } from "@agentrail/store";
import {
  compileFactory,
  createCoordinator,
  createScheduler,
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
import { afterEach, describe, expect, it } from "vitest";
import {
  createApp,
  createAutonomyControlDomain,
  createAutonomyControls,
  createAutonomySubmissionAuthority,
  createBrokerSubmissionFence,
  memorySource,
  type ReadModelSource,
  type TeamOptions,
} from "../src/index.ts";
import { resolveEscalationRef } from "../src/restricted-access.ts";
import { demoEvents, ORIGIN, OWNER, PORT } from "./helpers.ts";

const sqlite = (
  process.versions.bun
    ? await import("@agentrail/store/sqlite-bun")
    : await import("@agentrail/store/sqlite-node")
).open;

const digest = (value: unknown) =>
  `sha256:${createHash("sha256").update(canonical(value)).digest("hex")}`;

const host = "factory.test";
const addr = "100.64.0.1:4321";
const ownerId = "sam.owner";
const aliceId = "alice.user";
const tailnetIdentity = { kind: "tailnet", id: "2", login: "alice" } as const;

const dirs: string[] = [];
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

function makeSnapshot(
  aliceRoles: readonly Role[],
  aliceStatus: "active" | "deactivated" = "active",
): DirectorySnapshot {
  return {
    owner: ownerId,
    users: [
      { id: ownerId, status: "active", roles: ["admin"], identities: [] },
      {
        id: aliceId,
        status: aliceStatus,
        roles: [...aliceRoles],
        identities: [tailnetIdentity],
      },
    ],
    bindings: [],
    groups: [],
  };
}

function tailnetRequest(path: string, method = "GET", body?: unknown) {
  const origin = `https://${host}`;
  return new Request(origin + path, {
    method,
    headers: {
      host,
      origin,
      [REMOTE_ADDR_HEADER]: addr,
      "content-type": "application/json",
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
}

function teamConfig(getSnapshot: () => DirectorySnapshot): TeamOptions {
  return {
    node: "coord-1",
    directory: () => getSnapshot(),
    tailnet: {
      stateDir: "/tmp",
      port: PORT,
      tls: "tailnet-cert",
      hosts: [host],
      net: {
        whois: async () => ({
          ok: true as const,
          value: {
            kind: "user" as const,
            node: {
              id: "node-2",
              name: "alice-laptop",
              hostName: "alice-laptop",
              tailscaleIPs: ["100.64.0.1"],
            },
            user: { id: "2", loginName: "alice", displayName: "Alice" },
            tags: [],
            capMap: {},
          },
        }),
        expose: async () => ({
          ok: true as const,
          value: {
            url: `https://${host}`,
            port: PORT,
            target: `127.0.0.1:${PORT}`,
            tls: "tailnet-cert" as const,
          },
        }),
        unexpose: async () => ({ ok: true as const, value: undefined }),
      },
    },
  };
}

describe("Phase 4 Wave 2 server integration", () => {
  it("hides SRE and restricted-artifact inbox cards when restricted access is absent or revoked", async () => {
    const restrictedHash = digest("sre-mitigation-plan");
    const normalHash = digest("dev-patch");
    const items: InboxItem[] = [
      {
        id: "appr-sre-1",
        kind: "approval",
        title: "Checkout p99 spike",
        workItem: { id: "wi-sre-1", title: "Checkout p99 spike" },
        workflow: { name: "sre.investigate", version: 3 },
        owner: { kind: "user", id: aliceId },
        assignees: [{ kind: "user", id: aliceId }],
        mine: true,
        why: "Approve checkout deployment scale-up",
        since: "2026-12-05T12:00:00.000Z",
        stages: [],
        run: {
          id: "run-sre-1",
          status: "awaiting_approval",
        },
        actions: [],
        approval: {
          approvalId: "appr-sre-1",
          policy: "oncall_fast",
          approving: [{ name: "mitigation_plan", type: "sre/runbook_v1", hash: restrictedHash }],
          quorum: { required: 1, received: 0 },
          viewerApproved: false,
          friction: { viewArtifact: true, reason: false, channels: ["web"] },
        },
      },
      {
        id: "appr-dev-1",
        kind: "approval",
        title: "Fix typo",
        workItem: { id: "wi-dev-1", title: "Fix typo" },
        workflow: { name: "dev.issue-to-pr", version: 1 },
        owner: { kind: "user", id: aliceId },
        assignees: [{ kind: "user", id: aliceId }],
        mine: true,
        why: "Approve normal dev patch",
        since: "2026-12-05T12:01:00.000Z",
        stages: [],
        run: {
          id: "run-dev-1",
          status: "awaiting_approval",
        },
        actions: [],
        approval: {
          approvalId: "appr-dev-1",
          policy: "code_review",
          approving: [{ name: "patch", type: "git/diff", hash: normalHash }],
          quorum: { required: 1, received: 0 },
          viewerApproved: false,
          friction: { viewArtifact: false, reason: false, channels: ["web"] },
        },
      },
    ];

    const created = demoEvents().find((e) => e.type === "run.created")!;
    const fixtures = ["r_sre", "r_child", "r_public"].map((runId, i) => ({
      ...created,
      id: `fixture:${i + 1}` as const,
      stream: `run:${runId}`,
      payload: {
        ...created.payload,
        runId,
        template: {
          ...created.payload.template,
          name: i === 0 ? "sre.investigate" : "web.issue-to-pr",
        },
        ...(i === 1 && {
          inputs: [
            {
              name: "trace",
              type: "text/plain",
              classification: "restricted" as const,
              hash: restrictedHash,
              sourceHash: restrictedHash,
              schemaDigest: restrictedHash,
              sizeBytes: 1,
              secretScan: { result: "pass" as const, evidenceHash: restrictedHash },
            },
          ],
        }),
      },
    }));
    const base = memorySource(fixtures, { owner: OWNER, validateEvents: false });
    const childItems = ["question", "blocked", "returned", "approval"].map((kind) => ({
      ...items[1],
      id: `child-${kind}`,
      kind,
      run: { id: "r_child", status: "blocked" },
      workflow: { name: "web.issue-to-pr", version: 1 },
    })) as InboxItem[];
    const source: ReadModelSource = {
      ...base,
      inbox: async () => [...items, ...childItems],
      restrictedBlob: async (hash) => hash === restrictedHash,
    };

    let snapshot = makeSnapshot(["admin"]);
    const app = createApp({
      source,
      version: "0.0.0-test",
      me: OWNER,
      port: () => PORT,
      team: teamConfig(() => snapshot),
    });

    // Active restricted viewer sees both SRE and normal cards.
    const adminRes = await app.fetchOn("tailnet")(tailnetRequest(API_ROUTES.inbox));
    expect(adminRes.status).toBe(200);
    const adminItems = (await adminRes.json()) as InboxItem[];
    expect(adminItems.map((i) => i.id)).toEqual([
      "appr-sre-1",
      "appr-dev-1",
      ...childItems.map((i) => i.id),
    ]);
    const fetchPath = (path: string) => app.fetchOn("tailnet")(tailnetRequest(path));
    expect(await (await fetchPath(API_ROUTES.runs)).json()).toHaveLength(3);
    for (const id of ["r_sre", "r_child"])
      expect((await fetchPath(API_ROUTES.run.replace(":id", id))).status).toBe(200);

    // Revoking restricted role immediately hides the SRE card while keeping the normal card.
    snapshot = makeSnapshot(["viewer"]);
    expect(await (await fetchPath(API_ROUTES.runs)).json()).toHaveLength(1);
    for (const id of ["r_sre", "r_child"])
      expect((await fetchPath(API_ROUTES.run.replace(":id", id))).status).toBe(404);
    const viewerRes = await app.fetchOn("tailnet")(tailnetRequest(API_ROUTES.inbox));
    expect(viewerRes.status).toBe(200);
    const viewerItems = (await viewerRes.json()) as InboxItem[];
    expect(viewerItems.map((i) => i.id)).toEqual(["appr-dev-1"]);

    // Deactivating the user denies inbox access entirely.
    snapshot = makeSnapshot(["admin"], "deactivated");
    const revokedRes = await app.fetchOn("tailnet")(tailnetRequest(API_ROUTES.inbox));
    expect(revokedRes.status).toBe(401);
  });

  it("mounts autonomyRoutes behind live directory role and factoryOperator checks", async () => {
    const dir = mkdtempSync(join(tmpdir(), "sf-p4-w2-app-"));
    dirs.push(dir);
    const store = await openSqlite(sqlite, join(dir, "store.db"));
    try {
      const policy: AutonomyPolicy = {
        floor: {
          min_runs: 1,
          human_agreement: { comparator: ">=", value: 1 },
          reverts_14d: 0,
          false_positives: 0,
          high_findings: 0,
          audit_sample: 1,
          audit_backlog_max_age: "1d",
          audit_backlog_max_count: 1,
          demote_on: ["revert", "incident", "failed_audit", "policy_tightening", "audit_backlog"],
        },
        settings: {
          scope: { tiers: ["low"] },
          mode: "auto",
          promote_when: { min_runs: 1, human_agreement: ">=1", reverts_14d: 0 },
          audit_sample: 1,
          demote_on: ["revert", "incident", "failed_audit", "policy_tightening", "audit_backlog"],
        },
        workflow: "dev.merge",
        authorityNodes: ["coord-1"],
        scope: {
          tenantId: "tenant-a",
          teamId: "team-a",
          action: "git.merge",
          riskTier: "low",
          taskClass: "dev",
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
      const catalog = createAutonomyControlDomain([policy], digest, ["coord-1"]);
      const composed = composeDomains([{ prefix: "autonomy:", domain: catalog.domain }]);
      Object.assign(composed.projections, catalog.scopeProjections);
      const eng = engine(store, "coord-1", composed);
      const controls = createAutonomyControls(catalog, {
        handle: eng.handle,
        underAuthority: eng.retentionTransaction,
      });

      let snapshot = makeSnapshot(["admin"]);
      let isFactoryOp = false;
      const app = createApp({
        source: memorySource([], { owner: OWNER }),
        version: "0.0.0-test",
        me: OWNER,
        port: () => PORT,
        team: teamConfig(() => snapshot),
        autonomy: {
          controls,
          tenantId: "tenant-a",
          teamId: "team-a",
          factoryOperator: () => isFactoryOp,
        },
      });

      // Team admin can flip a team workflow kill switch.
      const teamSwitch = await app.fetchOn("tailnet")(
        tailnetRequest(`${API_PREFIX}/autonomy/switch`, "POST", {
          target: {
            kind: "workflow",
            tenantId: "tenant-a",
            teamId: "team-a",
            workflow: "dev.merge",
          },
          enabled: true,
          expectedGeneration: 0,
          reason: "incident containment",
        }),
      );
      expect(teamSwitch.status).toBe(200);
      expect((await teamSwitch.json()) as { generation: number }).toMatchObject({ generation: 1 });

      // Team admin without factoryOperator cannot flip the global kill switch.
      const globalDenied = await app.fetchOn("tailnet")(
        tailnetRequest(`${API_PREFIX}/autonomy/switch`, "POST", {
          target: { kind: "global" },
          enabled: true,
          expectedGeneration: 0,
          reason: "global stop",
        }),
      );
      expect(globalDenied.status).toBe(403);

      // Granting installation-wide factoryOperator permits the global kill switch.
      isFactoryOp = true;
      const globalAllowed = await app.fetchOn("tailnet")(
        tailnetRequest(`${API_PREFIX}/autonomy/switch`, "POST", {
          target: { kind: "global" },
          enabled: true,
          expectedGeneration: 0,
          reason: "global stop",
        }),
      );
      expect(globalAllowed.status).toBe(200);
      expect((await globalAllowed.json()) as { generation: number }).toMatchObject({
        generation: 1,
      });

      // Demoting role from admin to approver immediately refuses autonomy switch mutation.
      snapshot = makeSnapshot(["approver"]);
      const demotedDenied = await app.fetchOn("tailnet")(
        tailnetRequest(`${API_PREFIX}/autonomy/switch`, "POST", {
          target: {
            kind: "workflow",
            tenantId: "tenant-a",
            teamId: "team-a",
            workflow: "dev.merge",
          },
          enabled: false,
          expectedGeneration: 1,
          reason: "resume",
        }),
      );
      expect(demotedDenied.status).toBe(403);

      // Deactivating the admin immediately rejects the request as unauthenticated.
      snapshot = makeSnapshot(["admin"], "deactivated");
      const deactivatedDenied = await app.fetchOn("tailnet")(
        tailnetRequest(`${API_PREFIX}/autonomy/switch`, "POST", {
          target: {
            kind: "workflow",
            tenantId: "tenant-a",
            teamId: "team-a",
            workflow: "dev.merge",
          },
          enabled: false,
          expectedGeneration: 1,
          reason: "resume",
        }),
      );
      expect(deactivatedDenied.status).toBe(401);

      // Unauthenticated loopback request in team mode is rejected.
      const unauth = await app.fetch(
        new Request(`${ORIGIN}${API_PREFIX}/autonomy/switch`, {
          method: "POST",
          headers: {
            host: new URL(ORIGIN).host,
            "content-type": "application/json",
            origin: ORIGIN,
          },
          body: JSON.stringify({
            target: { kind: "global" },
            enabled: false,
            expectedGeneration: 1,
            reason: "nope",
          }),
        }),
      );
      expect(unauth.status).toBe(401);
    } finally {
      await store.close();
    }
  });

  it("fences an auto-approved effect when a kill switch fires before submission and reopens one same-hash human approval", async () => {
    const dir = mkdtempSync(join(tmpdir(), "sf-p4-w2-e2e-"));
    dirs.push(dir);
    const store = await openSqlite(sqlite, join(dir, "store.db"));
    const brokerStore = await openSqlite(sqlite, join(dir, "broker.db"));
    try {
      const workflowName = "earned.e2e";
      const effectName = "github.merge_pull_request";
      const policy: AutonomyPolicy = {
        floor: {
          min_runs: 0,
          human_agreement: { comparator: ">=", value: 0 },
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
          promote_when: { min_runs: 0, human_agreement: ">=0", reverts_14d: 0 },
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
      const catalog = createAutonomyControlDomain([policy], digest, ["coord-1"]);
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
        domains: [{ prefix: "autonomy:", domain: catalog.domain }],
        autonomyProjections: catalog.scopeProjections,
      });

      const controls = createAutonomyControls(catalog, {
        handle: (cmd) => wf.core.handle(cmd),
        underAuthority: wf.core.retentionTransaction,
      });

      const settleOnce = createAutonomyOutcomeJournal<EffectResult>(brokerStore, async () => ({
        accepted: false,
      }));
      let switchedBeforeSubmit = false;
      const withAuthority = createAutonomySubmissionAuthority<EffectResult>(
        catalog,
        controls,
        async (tx, req) => {
          const raw = await tx.get("projection", JSON.stringify(["run", `run:${req.runId}`]));
          if (!raw) throw Error("missing run");
          const run = JSON.parse(raw) as NonNullable<Awaited<ReturnType<typeof wf.view>>>;
          const revoked = Object.values(run.approvals).find((a) => a.approvalId === req.approvalId);
          return {
            riskTier: run.risk?.tier ?? "low",
            bindings: revoked?.bindsTo ?? [],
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
          if (!switchedBeforeSubmit) {
            switchedBeforeSubmit = true;
            // Fire the authenticated team workflow kill switch AFTER auto-approval and BEFORE submission.
            const res = await controls.setSwitch(
              {
                userId: "alice.admin",
                roles: ["admin"],
                tenantId: "tenant-a",
                teamId: "team-a",
              },
              {
                target: {
                  kind: "workflow",
                  tenantId: "tenant-a",
                  teamId: "team-a",
                  workflow: workflowName,
                },
                enabled: true,
                expectedGeneration: 0,
                reason: "emergency stop after auto-approval",
              },
            );
            expect(res.ok).toBe(true);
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
            mode: "auto",
            shadowPrediction: { wouldAutoApprove: true, vetoes: [] },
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

      const submitted = await coordinator.submitWorkItem({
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
      });
      if (!submitted.ok) throw Error(submitted.error.message);
      const runId = submitted.value.runId;

      await scheduler.drain();

      // Kill switch fired before submission: 0 downstream mutations, 1 effect.fenced, 1 same-hash human fallback.
      expect(switchedBeforeSubmit).toBe(true);
      expect(effectors.calls.filter((c) => c.effect === effectName)).toHaveLength(0);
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
      const decided = await coordinator.act(
        runId,
        {
          kind: "decide",
          approvalId: fallback.approvalId,
          decision: "approve",
          bindsTo: fallback.bindsTo,
        },
        SIMULATED.reviewer,
        "k-human-approve",
      );
      expect(decided.ok).toBe(true);

      await scheduler.drain();
      expect(effectors.calls.filter((c) => c.effect === effectName)).toHaveLength(1);
      expect((await wf.view(runId))?.status).toBe("succeeded");
    } finally {
      await brokerStore.close();
      await store.close();
    }
  });
});

it("withholds escalation resolution when restricted access is revoked during lookup", async () => {
  let restricted = true;
  expect(
    await resolveEscalationRef(
      digest("ref"),
      async () => ({ read: true, restricted }),
      async () => {
        restricted = false;
        return { runId: "r_child", approvalId: "approval" };
      },
    ),
  ).toBeUndefined();
});

it("keeps ordinary dev runs with harness transcripts visible to approvers while hiding restricted SRE work items and ledger rows (N1 & N3)", async () => {
  const { createProjection, toEvents } = await import("../src/index.ts");
  const now = 1_700_000_000_000;
  const p = createProjection({ owner: OWNER, now: () => now });
  const devRunId = "r_devn1";
  const sreRunId = "r_sren3";
  const transcriptHash = digest("agent-transcript");
  const patchHash = digest("dev-patch-n1");
  const sreHash = digest("sre-mitigation-n3");
  const actor = { kind: "system" as const, component: "coordinator" };
  const events = toEvents(
    [
      {
        stream: "work_item:w_dev1",
        type: "work_item.created",
        at: now,
        payload: {
          workItem: {
            id: "w_dev1",
            title: "Ordinary dev bugfix",
            domain: "software",
            source: { type: "github.issue_labeled", externalId: "acme/app#1" },
            requester: OWNER,
            createdAt: new Date(now).toISOString(),
          },
        },
      },
      {
        stream: `run:${devRunId}`,
        type: "run.created",
        at: now + 1,
        payload: {
          runId: devRunId,
          workItemId: "w_dev1",
          template: { name: "dev.issue-to-pr", version: 1, digest: digest("tpl-dev") },
          configDigest: digest("cfg-dev"),
          initiator: OWNER,
        },
      },
      {
        stream: `run:${devRunId}`,
        type: "artifact.recorded",
        at: now + 2,
        payload: {
          manifest: {
            name: "transcript",
            type: "harness/transcript",
            schemaVersion: 1,
            hash: transcriptHash,
            sizeBytes: 128,
            sensitivity: "restricted",
            producedBy: { runId: devRunId, stage: { id: "implement", attempt: 1 } },
            derivedFrom: [],
            createdAt: new Date(now + 2).toISOString(),
          },
        },
      },
      {
        stream: `run:${devRunId}`,
        type: "artifact.recorded",
        at: now + 3,
        payload: {
          manifest: {
            name: "change",
            type: "text/plain",
            schemaVersion: 1,
            hash: patchHash,
            sizeBytes: 64,
            sensitivity: "normal",
            producedBy: { runId: devRunId, stage: { id: "implement", attempt: 1 } },
            derivedFrom: [],
            createdAt: new Date(now + 3).toISOString(),
          },
        },
      },
      {
        stream: `run:${devRunId}`,
        type: "approval.requested",
        at: now + 4,
        payload: {
          runId: devRunId,
          stage: { id: "review", attempt: 1 },
          approvalId: "appr_dev_n1",
          policy: "code_review",
          bindsTo: [{ name: "change", hash: patchHash }],
          quorum: [{ group: "reviewers", required: 1, eligible: [{ kind: "user", id: aliceId }] }],
          excluded: [],
        },
      },
      {
        stream: `run:${devRunId}`,
        type: "run.status_changed",
        at: now + 4,
        payload: {
          runId: devRunId,
          from: "running",
          to: "awaiting_approval",
          reason: "approval",
          waiting: {
            owner: { kind: "user", id: aliceId },
            deadline: new Date(now + 3600_000).toISOString(),
          },
        },
      },
      {
        stream: "work_item:w_sre1",
        type: "work_item.created",
        at: now + 5,
        payload: {
          workItem: {
            id: "w_sre1",
            title: "SECRET production outage title",
            domain: "sre",
            source: { type: "pagerduty.incident_triggered", externalId: "pd-99" },
            requester: OWNER,
            createdAt: new Date(now + 5).toISOString(),
          },
        },
      },
      {
        stream: `run:${sreRunId}`,
        type: "run.created",
        at: now + 6,
        payload: {
          runId: sreRunId,
          workItemId: "w_sre1",
          template: { name: "sre.investigate", version: 3, digest: digest("tpl-sre") },
          configDigest: digest("cfg-sre"),
          initiator: OWNER,
        },
      },
      {
        stream: `run:${sreRunId}`,
        type: "artifact.recorded",
        at: now + 7,
        payload: {
          manifest: {
            name: "mitigation_plan",
            type: "sre/runbook_v1",
            schemaVersion: 1,
            hash: sreHash,
            sizeBytes: 64,
            sensitivity: "restricted",
            producedBy: { runId: sreRunId, stage: { id: "propose", attempt: 1 } },
            derivedFrom: [],
            createdAt: new Date(now + 7).toISOString(),
          },
        },
      },
      {
        stream: `run:${sreRunId}`,
        type: "run.status_changed",
        at: now + 8,
        payload: { runId: sreRunId, from: "running", to: "succeeded", reason: "completed" },
      },
    ].map((f) => ({ ...f, typeVersion: 1, actor })) as Parameters<typeof toEvents>[0],
  );
  for (const ev of events) p.apply(ev);
  expect(p.restrictedRun(devRunId)).toBe(false);
  expect(p.restrictedRun(sreRunId)).toBe(true);

  const source = memorySource(events, { owner: OWNER });
  let snapshot = makeSnapshot(["approver"]);
  const app = createApp({
    source,
    version: "0.0.0-test",
    me: OWNER,
    port: () => PORT,
    team: teamConfig(() => snapshot),
    coordinator: {
      submitWorkItem: async () => ({ ok: false, error: { code: "unsupported", message: "stub" } }),
      act: async () => ({ ok: false, error: { code: "unsupported", message: "stub" } }),
      estimate: async () => ({ ok: false, error: { code: "unsupported", message: "stub" } }),
    },
  });

  // N1: approver (without read_restricted) STILL sees the ordinary dev run, its detail (without transcript), and its approval.
  const runsRes = await app.fetchOn("tailnet")(tailnetRequest(API_ROUTES.runs));
  expect(runsRes.status).toBe(200);
  expect(((await runsRes.json()) as { id: string }[]).map((r) => r.id)).toEqual([devRunId]);

  const detailRes = await app.fetchOn("tailnet")(tailnetRequest(`/api/v0/runs/${devRunId}`));
  expect(detailRes.status).toBe(200);
  const detail = (await detailRes.json()) as {
    transcripts?: unknown[];
    artifacts?: { hash: string }[];
  };
  expect(detail.transcripts ?? []).toEqual([]);

  const inboxRes = await app.fetchOn("tailnet")(tailnetRequest(API_ROUTES.inbox));
  expect(inboxRes.status).toBe(200);
  expect(((await inboxRes.json()) as { id: string }[]).map((i) => i.id)).toEqual(["appr_dev_n1"]);

  // N3: approver sees neither the SRE work item nor the SRE ledger entry, and gets 404 on SRE run events.
  const wiRes = await app.fetchOn("tailnet")(tailnetRequest(API_ROUTES.workItems));
  expect(wiRes.status).toBe(200);
  const wiBody = (await wiRes.json()) as { workItem: { id: string; title: string } }[];
  expect(wiBody.map((w) => w.workItem.id)).toEqual(["w_dev1"]);
  expect(JSON.stringify(wiBody)).not.toContain("SECRET production outage title");

  const ledgerRes = await app.fetchOn("tailnet")(tailnetRequest(API_ROUTES.ledger));
  expect(ledgerRes.status).toBe(200);
  expect(((await ledgerRes.json()) as { runId: string }[]).some((e) => e.runId === sreRunId)).toBe(
    false,
  );

  const sreEventsRes = await app.fetchOn("tailnet")(
    tailnetRequest(`/api/v0/runs/${sreRunId}/events`),
  );
  expect(sreEventsRes.status).toBe(404);

  // P4-R2Cr2 R1: global /api/v0/events SSE stream must ALSO filter restricted work_item.created titles.
  const globalEventsRes = await app.fetchOn("tailnet")(tailnetRequest(API_ROUTES.events));
  expect(globalEventsRes.status).toBe(200);
  const reader = globalEventsRes.body!.getReader();
  const dec = new TextDecoder();
  let globalEventsText = "";
  for (let i = 0; i < 20; i++) {
    const chunk = await Promise.race([
      reader.read(),
      new Promise<{ done: true; value: undefined }>((resolve) =>
        setTimeout(() => resolve({ done: true, value: undefined }), 150),
      ),
    ]);
    if (chunk.value) globalEventsText += dec.decode(chunk.value, { stream: true });
    if (chunk.done) break;
  }
  await reader.cancel();
  expect(globalEventsText).not.toContain("SECRET production outage title");
  expect(globalEventsText).toContain("Ordinary dev bugfix");

  // Admin (with read_restricted) sees both work items and both runs.
  snapshot = makeSnapshot(["admin"]);
  const adminWiRes = await app.fetchOn("tailnet")(tailnetRequest(API_ROUTES.workItems));
  expect(adminWiRes.status).toBe(200);
  expect(
    ((await adminWiRes.json()) as { workItem: { id: string } }[]).map((w) => w.workItem.id),
  ).toContain("w_sre1");
});
