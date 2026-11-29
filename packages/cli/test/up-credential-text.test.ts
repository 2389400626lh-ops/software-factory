// Synthetic factory up with a team coordinator, a local bare forge and two branch leases.
import { expect, it } from "vitest";
import { memorySecretStore } from "../src/up-secrets.ts";
import { allEvents, checkout, factoryYaml, OWNER, SLUG } from "./wave4/support.ts";

it("factory up scrubs registered integration and freshly issued git credentials from notes and dispatched context", async () => {
  const signing = "test-token-f85-intake";
  const gitToken = "test-token-f85-installation";
  const pasted = `check ${signing} and ${gitToken}`;
  const clean = "check [redacted] and [redacted]";
  const c = await checkout({
    short: true,
    files: {
      "factory.yaml": factoryYaml()
        .replace(
          "  pools:",
          "      - { id: alerts, type: sentry.issue_alert, filter: { repo: acme/widget }, workflow: acme.triage }\n  pools:",
        )
        .replace("type: local, isolation: direct", "type: docker, isolation: container"),
      "workflows/acme.yaml": `apiVersion: factory/v1beta1
kind: WorkflowTemplate
metadata: { name: acme.triage, version: 1 }
spec:
  artifacts: { change: { type: git/change } }
  stages:
    - id: generate
      kind: fanout
      width: 2
      share: blackboard
      select: { strategy: best_by, by: "-diff.lines" }
      stage: { kind: agent, agent: implement, permissions: workspace_write, outputs: [change] }
`,
    },
  });
  try {
    const up = await c.start({
      team: true,
      args: { hooksPort: 0 },
      rt: {
        secrets: memorySecretStore({ "intake.alerts.signing_secret": signing }),
        gitCredential: async () => ({
          ok: true,
          value: { token: gitToken, expiresAt: Date.now() + 60_000 },
        }),
      },
    });
    const a = up.agents;
    if (!a?.server.context) throw Error("missing factory up context service");
    const run = await a.coordinator.submitWorkItem({
      title: "Update the widget",
      source: { type: "factory.web", deliveryId: "f85" },
      requester: { kind: "user", id: OWNER },
      repo: SLUG,
      workflow: "acme.triage",
      dedupeKey: "manual:f85",
    });
    if (!run.ok) throw Error(run.error.message);
    const d = a.scheduler.workers;
    const worker = "fixture-worker";
    d.admit(worker, { key: "fixture-worker", trusted: false, pools: "*", tags: [], relay: false });
    expect(
      (
        await d.hello(worker, {
          protocol: 1,
          version: "fixture",
          pools: ["workers"],
          providers: ["docker"],
          harnesses: ["claude-code"],
          capacity: { agents: 2 },
        })
      ).ok,
    ).toBe(true);
    async function claim(runId: string, claimId: string) {
      const got = await d.claimRun(
        runId,
        worker,
        { claimId, free: 1, waitMs: 0 },
        new AbortController().signal,
      );
      if (!got.ok || !got.value) throw Error(got.ok ? "no assignment" : got.error.code);
      return got.value;
    }
    const first = await claim(run.value.runId, "first");
    expect(c.proxy.tokens.includes(gitToken)).toBe(true);
    const created = await a.server.context.service.create(
      { key: "f85-context", actor: { kind: "user", id: OWNER } },
      {
        recordId: "conv_f85",
        kind: "convention",
        content: {
          title: "Widget",
          body: pasted,
          scope: { level: "repository", repository: SLUG },
        },
      },
    );
    expect(created.ok).toBe(true);
    expect((await d.blackboard.append(worker, first.lease.fence, { text: pasted })).ok).toBe(true);
    const sibling = await claim(run.value.runId, "second");
    const board = await d.blackboard.read(worker, sibling.lease.fence);
    const item = sibling.request.context?.pack?.items.find((item) => item.id === "conv_f85");
    const event = (await allEvents(up)).find((e) => e.type === "blackboard.note_appended");
    expect({
      context: item?.text.endsWith(clean),
      board: board.ok && board.value.notes[0]?.text === clean,
      event: event?.payload.text === clean,
    }).toEqual({ context: true, board: true, event: true });
  } finally {
    await c.dispose();
  }
}, 90_000);

it("hands the attempt back and warns once when the Git credential registry is full (P2-F96)", async () => {
  const c = await checkout({
    short: true,
    files: {
      "factory.yaml": factoryYaml().replace(
        "type: local, isolation: direct",
        "type: docker, isolation: container",
      ),
    },
  });
  try {
    let token = "test-token-new";
    let primed = false;
    const up = await c.start({
      team: true,
      rt: {
        gitCredential: async () => ({
          ok: true,
          value: { token, expiresAt: Date.now() + 3_600_000 },
        }),
        gitProxy: {
          ...c.proxy,
          async open(request) {
            if (!primed) {
              const signal = new AbortController().signal;
              // The same provider the proxy uses for refresh, without waiting for real expiries.
              for (let i = 0; i < 1024; i++) {
                token = `test-token-live-${i}`;
                if (!(await request.credential(signal)).ok)
                  throw Error("unexpected refusal below cap");
              }
              primed = true;
              token = "test-token-new";
            }
            return c.proxy.open(request);
          },
        },
      },
    });
    if (!up.agents) throw Error("missing factory agents");
    const run = await up.agents.coordinator.submitWorkItem({
      title: "Update the widget",
      source: { type: "factory.web", deliveryId: "cap" },
      requester: { kind: "user", id: OWNER },
      repo: SLUG,
      workflow: "acme.triage",
      dedupeKey: "manual:cap",
    });
    if (!run.ok) throw Error(run.error.message);
    const workers = up.agents.scheduler.workers;
    const worker = "fixture-worker";
    workers.admit(worker, { key: worker, trusted: false, pools: "*", tags: [], relay: false });
    const hello = await workers.hello(worker, {
      protocol: 1,
      version: "fixture",
      pools: ["workers"],
      providers: ["docker"],
      harnesses: ["claude-code"],
      capacity: { agents: 1 },
    });
    expect(hello.ok).toBe(true);
    const claim = (claimId: string) =>
      workers.claimRun(
        run.value.runId,
        worker,
        { claimId, free: 1, waitMs: 0 },
        new AbortController().signal,
      );
    for (const id of ["full", "still-full"]) {
      const result = await claim(id);
      expect(
        !result.ok && result.error.code === "unavailable" && (result.error.retryAfterMs ?? 0) > 0,
      ).toBe(true);
    }
    const events = await allEvents(up);
    expect(events.filter((e) => e.type === "lease.released")).toHaveLength(2);
    expect(c.warnings.filter((s) => s.includes("1024"))).toHaveLength(1);
    token = "test-token-live-0";
    const retry = await claim("reuse-live-token");
    expect(retry.ok && retry.value?.request.stage.attempt).toBe(1);
  } finally {
    await c.dispose();
  }
}, 90_000);
