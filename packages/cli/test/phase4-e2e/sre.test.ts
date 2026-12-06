import { createHmac } from "node:crypto";
import { join } from "node:path";
import { approvalPolicies } from "@agentrail/approvals";
import { API_ROUTES, type LedgerResponse } from "@agentrail/contracts";
import { directoryView } from "@agentrail/directory";
import {
  createRunbookEffector,
  onCallEscalation,
  previewRunbook,
  type RunbookPlan,
  reproductionInput,
  sloRecoveryCheck,
} from "@agentrail/effectors";
import { mineMetaFindings } from "@agentrail/evals";
import { createPushIntake, openPushAdmissionStore } from "@agentrail/intake";
import { routeOnCallEscalation } from "@agentrail/notify";
import { createApp, createPhase4Authority, resolveEscalationRef } from "@agentrail/server";
import {
  canonical,
  digestOf,
  type HandoffAuthority,
  memoryBlobStore,
  runIdFor,
} from "@agentrail/workflow";
import { expect, it } from "vitest";
import { runPhase4Command } from "../../src/phase4/index.ts";
import { createForgeObserver } from "../../src/up-reviews.ts";
import { makeSnapshot, tailnetRequest, teamConfig } from "./restricted-http.ts";
import { type Stack, start, user } from "./stack.ts";
import { install } from "./workspace.ts";

it("resolves restricted citations, escalates opaquely, verifies the runbook SLO and releases a scanned dev handoff", async () => {
  const w = await install(),
    blobs = memoryBlobStore(),
    clock = { now: Date.UTC(2026, 11, 1) };
  const title = "Restricted checkout incident INC-41",
    human = "alice.user";
  const sourceId = "checkout_pd",
    secret = "test-token-pagerduty";
  const intake = createPushIntake({
    sources: [
      {
        id: sourceId,
        type: "pagerduty.incident_triggered",
        workflow: "sre.investigate",
        filter: { repo: "acme/app" },
      },
    ],
    sourceSecrets: [{ sourceId, secrets: [secret] }],
  });
  if (!intake.ok) throw Error(intake.error.join(", "));
  const body = new TextEncoder().encode(
    JSON.stringify({
      event: {
        id: "event-41",
        event_type: "incident.triggered",
        occurred_at: new Date(clock.now).toISOString(),
        data: { id: "INC-41", title },
      },
    }),
  );
  const webhook = {
    transport: "webhook" as const,
    sourceId,
    receivedAt: clock.now,
    body,
    headers: {
      "x-pagerduty-signature": "v1=" + createHmac("sha256", secret).update(body).digest("hex"),
    },
  };
  const verified = intake.value.verify(webhook, clock.now);
  if (!verified.ok) throw Error(verified.message);
  const parsed = intake.value.parse(verified.delivery);
  if (!parsed.ok) throw Error(parsed.message);
  const id = runIdFor(parsed.observations[0]!.deliveryId);
  const scope = { tenant: "fixture", team: "sre", incident: "INC-41" };
  const grant = { ...scope, principalId: "verifier", canReadRestricted: true, retained: true };
  const citation = {
    call_hash: digestOf("read monitor"),
    result_hash: digestOf("recorded metrics"),
  };
  const report = {
    confidence: "high" as const,
    needs_code_fix: true,
    claims: [{ text: "Checkout p99 exceeded SLO", citations: [citation] }],
  };
  const plan: RunbookPlan = {
    ...scope,
    run_id: id,
    runbook: "scale_deployment",
    target: "checkout",
    replicas: 3,
    revision: digestOf("approved revision"),
  };
  const policy = {
    ...scope,
    runId: id,
    target: plan.target,
    maxReplicas: 4,
    revision: plan.revision,
  };
  const observed = { state_hash: digestOf("deployment"), current_replicas: 2 };
  const preview = previewRunbook(plan, policy, observed)!;
  const derivative = { steps: ["Open a test checkout"], expected: "Returns within the SLO" };
  const bytes = new TextEncoder().encode(canonical(derivative));
  const hash = digestOf(derivative),
    sourceHash = digestOf(report),
    applied: string[] = [];
  let stack: Stack, scan: string | undefined, releaseId: string | undefined;
  const handoffs: HandoffAuthority = {
    inspect(s, input, requested) {
      if (
        !releaseId ||
        !scan ||
        requested !== hash ||
        s.parentRunId !== id ||
        s.workflow !== "web.issue-to-pr@1"
      )
        return;
      return {
        binding: {
          name: input.name,
          type: input.type,
          schemaDigest: input.schemaDigest,
          hash,
          sourceHash,
          sizeBytes: bytes.length,
          classification: "restricted",
          secretScan: { result: "pass", evidenceHash: scan },
          sanitizationApprovalId: releaseId,
        },
        sourceClassification: "restricted",
        callerCanRead: true,
        childCanRead: true,
        sameTenantAndTeam: true,
        retained: true,
        restrictedOutputsEnforced: true,
        validated: { hash, schemaDigest: input.schemaDigest, redacted: true },
        scan: { hash, evidenceHash: scan, result: "pass" },
        approval: {
          id: releaseId,
          actor: user(human),
          sourceHash,
          derivativeHash: hash,
          canReadSource: true,
        },
      };
    },
    read: async (s, b) => (s.parentRunId === id && b.hash === hash ? bytes : undefined),
  };
  const effector = createRunbookEffector({
    async withSubmission(req, _signal, submit) {
      const a = (await stack.engine.view(req.runId))?.approvals[req.approval!.approvalId],
        d = a?.decisions[0];
      if (!d || !a) return "refused";
      return submit(
        {
          plan,
          policy,
          observed,
          approval: {
            id: a.approvalId,
            actor: d.actor,
            active: a.status === "satisfied",
            onCall: d.actor.id === human,
            independent: d.actor.id !== req.workItem.requester.id,
            channel: d.channel,
            hash: a.bindsTo[0]!.hash,
          },
        },
        async (p) => {
          applied.push(p.hash);
          return "applied";
        },
      );
    },
  });
  const approvals = approvalPolicies();
  const setup = createPhase4Authority([], digestOf, ["fixture"]);
  stack = await start({
    ...w,
    blobs,
    clock,
    output: (req, a) => {
      if (req.runId !== id) return;
      if (req.permissions !== "read_only") throw Error("Incident agent received write access");
      return { hypotheses: report, mitigation_plan: preview.preview, reproduction: derivative }[
        a.name
      ];
    },
    domains: {
      sre: {
        citations: {
          incident: async () => ({ scope, principalId: grant.principalId, grant, report }),
          call: async (_s, key) =>
            key === citation.call_hash
              ? {
                  scope,
                  grant,
                  callHash: key,
                  resultHash: citation.result_hash,
                  tool: "datadog.get_monitor",
                  permission: "read_only",
                }
              : undefined,
        },
        runbookDryRun: async () => previewRunbook(plan, policy, observed),
        handoffScan: {
          schemaDigest: reproductionInput.schemaDigest,
          scanner: {
            open: async () => ({
              installScanner: async () => {},
              writeFile: async (_rev, path, content) => {
                if (path === "input/reproduction.json") expect(content).toEqual(bytes);
              },
              readFile: async () => new TextEncoder().encode("[]"),
              dispose: async () => {},
              exec: async () => ({
                code: 0,
                reason: "exit",
                durationMs: 2,
                stdout: "",
                stderr: "",
              }),
            }),
            record: async (_ctx, p) => {
              if (p.hash !== hash) throw Error("Unexpected scan");
              scan = digestOf(p);
              return scan;
            },
          },
        },
      },
    },
    effectors: [effector],
    engine: {
      domains: setup.domains,
      handoffs,
      approvals: {
        ...approvals,
        open(input) {
          // The recorded on-call schedule supplies the principal for this request.
          if (input.policy.approvers?.resolver === "oncall")
            return approvals.open({
              ...input,
              policy: { ...input.policy, approvers: { static: ["user:" + human] } },
            });
          return approvals.open(input);
        },
      },
    },
    scheduler: {
      resolverInputs: async () => ({ teams: { sre: [user(human)] } }),
      observer: createForgeObserver({
        get: async () => {
          throw Error("Unexpected forge lookup for an SLO");
        },
        liveVerifiers: {
          async slo_recovered(req) {
            if (
              req.effect !== "runbook.exec" ||
              req.artifactHash !== preview.hash ||
              req.gate !== "slo_recovered"
            )
              throw Error("Unexpected live subject");
            const target = {
              ...scope,
              dryRunHash: preview.hash,
              slo: "checkout-latency-p99",
              appliedAtMs: req.since,
              maxLatencyMs: 500,
            };
            const end = clock.now;
            return {
              ok: true,
              value: sloRecoveryCheck(
                target,
                {
                  targetHash: digestOf(target),
                  startMs: req.since,
                  endMs: end,
                  complete: true,
                  worstP99Ms: 480,
                },
                end,
              ),
            };
          },
        },
      }),
    },
  });
  try {
    const admitted = await intake.value.processDelivery(
      webhook,
      clock.now,
      directoryView(makeSnapshot(["admin"])),
      stack.coordinator,
      openPushAdmissionStore(join(w.repo, "admissions")),
    );
    expect(admitted.ok).toBe(true);
    expect((await stack.engine.view(id))?.workItem.source.type).toBe(
      "pagerduty.incident_triggered",
    );
    await stack.scheduler.drain();
    const pending = Object.values((await stack.engine.view(id))!.approvals)[0];
    if (!pending) throw Error(JSON.stringify((await stack.history()).slice(-5)));
    const notice = onCallEscalation(
      {
        ...scope,
        runId: id,
        approvalId: pending.approvalId,
        requestedAtMs: clock.now,
        state: "pending",
        escalated: false,
      },
      clock.now + 600000,
      "test-token-notification",
    )!;
    let snapshot = makeSnapshot(["admin"]);
    const [delivery] = routeOnCallEscalation(notice, user(human), directoryView(snapshot), [
      "slack",
    ]);
    expect(delivery?.notification).toMatchObject({ ref: notice.requestRef, runId: "opaque" });
    expect(JSON.stringify(delivery)).not.toContain(title);
    const team = { tenantId: scope.tenant, teamId: scope.team };
    const authority = setup.bind({
      handle: stack.engine.core.handle,
      underAuthority: stack.engine.core.retentionTransaction,
    });
    const app = createApp({
      source: stack.source,
      version: "fixture",
      me: user("sam.owner"),
      port: () => 7347,
      team: teamConfig(() => snapshot),
      coordinator: stack.coordinator,
      autonomy: {
        ...team,
        controls: authority.controls,
        views: {
          team,
          authority,
          resolveOpaqueRef: (ref, rights) =>
            resolveEscalationRef(ref, rights, async (key) =>
              key === notice.requestRef ? { runId: id, approvalId: pending.approvalId } : undefined,
            ),
        },
      },
    });
    const fetchPath = (path: string) => app.fetchOn("tailnet")(tailnetRequest(path));
    await stack.submit("meta.improve", "Public stream watermark");
    await stack.source.sync();
    for (const role of ["admin", "approver"] as const) {
      snapshot = makeSnapshot([role]);
      for (const path of [API_ROUTES.workItems, API_ROUTES.inbox]) {
        const r = await fetchPath(path);
        expect(r.status).toBe(200);
        expect((await r.text()).includes(title)).toBe(role === "admin");
      }
      const events = await fetchPath(API_ROUTES.events),
        reader = events.body!.getReader();
      let text = "";
      try {
        while (!text.includes("Public stream watermark")) {
          const chunk = await reader.read();
          if (chunk.done) break;
          text += new TextDecoder().decode(chunk.value);
        }
      } finally {
        await reader.cancel();
      }
      expect(text).toContain("Public stream watermark");
      expect(text.includes(title)).toBe(role === "admin");
      const lines: string[] = [];
      const code = await runPhase4Command(["opaque", "resolve", notice.requestRef, "--json"], {
        out: (l) => lines.push(l),
        err: (l) => lines.push(l),
        request: async (path) => {
          const r = await fetchPath(path);
          return { body: await r.json(), status: r.status };
        },
      });
      expect(code).toBe(role === "admin" ? 0 : 1);
      expect(lines.join("").includes(id)).toBe(role === "admin");
    }
    await stack.approve(id, human);
    await stack.scheduler.drain();
    expect(applied).toEqual([preview.hash]);
    clock.now += 600000;
    await stack.scheduler.drain();
    const release = Object.values((await stack.engine.view(id))!.approvals).find(
      (a) => a.policy === "derivative_review",
    );
    expect(release?.bindsTo).toEqual([{ name: "reproduction", hash }]);
    expect(scan).toBeTruthy();
    releaseId = release!.approvalId;
    await stack.approve(id, human);
    await stack.scheduler.drain();
    const child = (await stack.history())
      .filter((e) => e.type === "run.created")
      .find((e) => e.payload.template.name === "web.issue-to-pr");
    expect(child?.payload.parentRunId).toBe(id);
    expect((await stack.engine.view(id))?.status).toBe("succeeded");
    const passed = (await stack.history())
      .filter((e) => e.type === "gate.result_recorded")
      .filter((e) => e.payload.runId === id && e.payload.result === "pass")
      .map((e) => e.payload.gate);
    expect(passed).toEqual(expect.arrayContaining(["citations_resolve", "dry_run", "secret_scan"]));
    expect(child?.payload.inputs?.[0]).toMatchObject({
      hash,
      sourceHash,
      classification: "restricted",
      sanitizationApprovalId: releaseId,
    });
    await stack.source.sync();
    for (const role of ["admin", "approver"] as const) {
      snapshot = makeSnapshot([role]);
      const ledger = await fetchPath(API_ROUTES.ledger);
      expect(ledger.status).toBe(200);
      const entries = (await ledger.json()) as LedgerResponse;
      expect(entries.some((e) => e.runId === id)).toBe(role === "admin");
      if (role === "admin") {
        const mined = mineMetaFindings(
          entries,
          new Map([[id, { classification: "restricted", parents: [] }]]),
          { from: "2026-11-01", to: "2027-01-01" },
        );
        expect(mined.entries).toBe(0);
      }
    }
  } finally {
    await stack.close();
    await w.close();
  }
}, 15000);
