import {
  API_ROUTES,
  type BudgetsResponse,
  type ContextSearchResponse,
  type StageInstance,
  TEAM_API_ROUTES,
} from "@agentrail/contracts";
import { type AccessRecord, leaseIdOf, leaseRecords, memoryStore } from "@agentrail/workflow";
import { expect, it } from "vitest";
import { type CatalogFact, coreSource, demoData, demoTeam } from "../src/index.ts";
import type { AttemptContextProvenance } from "../src/source.ts";
import { demoApp, NOW, ORIGIN, OWNER } from "./helpers.ts";

it("serves the demo context, team policy and budget windows to a read-only viewer", async () => {
  const store = memoryStore();
  const source = await coreSource(store, { node: "demo", owner: OWNER });
  try {
    const demo = await demoTeam(NOW, OWNER, store, source);
    const { request } = demoApp({ source, demo });
    expect(await (await request(API_ROUTES.me)).json()).toMatchObject({
      mode: "team",
      can: ["read"],
    });
    const context = await request(TEAM_API_ROUTES.context);
    expect(context.status).toBe(200);
    expect(((await context.json()) as ContextSearchResponse).hits).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ kind: "convention", scope: { level: "team" } }),
        expect.objectContaining({
          kind: "decision",
          scope: { level: "repository", repository: "acme/billing" },
        }),
        expect.objectContaining({
          kind: "note",
          scope: { level: "paths", repository: "acme/billing", paths: ["src/payments/**"] },
        }),
      ]),
    );
    const record = await request(TEAM_API_ROUTES.contextRecord.replace(":id", "ctx_coding"));
    expect(await record.json()).toMatchObject({
      record: { id: "ctx_coding", revision: 2 },
      revisions: [{ revision: 1 }, { revision: 2 }],
    });
    const policy = await request(TEAM_API_ROUTES.teamPolicy);
    expect(policy.status).toBe(200);
    expect(await policy.json()).toMatchObject({ version: 1, policy: { kind: "TeamPolicy" } });
    const budgets = await request(TEAM_API_ROUTES.budgets);
    expect(budgets.status).toBe(200);
    expect(((await budgets.json()) as BudgetsResponse).windows).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ scope: { kind: "team" }, spentUsd: 18.5 }),
      ]),
    );
    expect(
      (
        await request(TEAM_API_ROUTES.context, {
          method: "POST",
          headers: { origin: ORIGIN, "content-type": "application/json" },
          body: JSON.stringify({
            kind: "note",
            content: { scope: { level: "team" }, title: "Test", body: "Test" },
          }),
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await request(TEAM_API_ROUTES.teamPolicy, {
          method: "PUT",
          headers: { origin: ORIGIN, "content-type": "application/json" },
          body: JSON.stringify({
            expect: 1,
            policy: { apiVersion: "factory/v1beta1", kind: "TeamPolicy", spec: {} },
          }),
        })
      ).status,
    ).toBe(403);
  } finally {
    await source.close();
    await store.close();
  }
});

it("discloses only the record IDs and revisions saved for each visible dispatch", async () => {
  const store = memoryStore();
  const source = await coreSource(store, { node: "demo", owner: OWNER });
  const runId = "r_demoagent";
  const stream = `run:${runId}`;
  const route = API_ROUTES.run.replace(":id", runId);
  try {
    const seed = demoData(NOW, OWNER).seed.filter((fact) => fact.stream === stream);
    await source.append(seed.map((fact, i) => ({ ...fact, key: `fixture:${i}` })));
    const { request } = demoApp({ source });
    expect(await (await request(route)).json()).not.toHaveProperty("contextProvenance");

    const first: StageInstance = { id: "implement", attempt: 1 };
    const retry: StageInstance = { id: "implement", attempt: 2 };
    const branch: StageInstance = { id: "implement", attempt: 2, branch: "b1" };
    const grants = [first, retry, branch].map((stage, i) => ({
      leaseId: leaseIdOf(runId, stage, {
        stream,
        holder: "demo-worker",
        epoch: i + 1,
        generation: 1,
      }),
      runId,
      stage,
      worker: "demo-worker",
      pool: "dev",
      epoch: i + 1,
      expiresAt: new Date(NOW + 60_000).toISOString(),
      heartbeatSeconds: 15,
    }));
    await source.append(
      grants.map((payload): CatalogFact & { key: string } => ({
        type: "lease.granted",
        typeVersion: 1,
        payload,
        stream,
        at: NOW,
        actor: { kind: "system", component: "scheduler" },
        key: payload.leaseId,
      })),
    );
    const records = leaseRecords(store);
    for (const [i, grant] of grants.entries()) {
      // The last grant has no durable request. The first two each pin their own revision.
      if (grant.stage.branch) continue;
      const revision = i + 1;
      const record: AccessRecord = {
        ...grant,
        fence: { stream, holder: grant.worker, epoch: grant.epoch, generation: 1 },
        claimId: grant.leaseId,
        grantedAt: NOW,
        cap: NOW + 60_000,
        trusted: true,
        renewed: true,
        request: {
          runId,
          stage: grant.stage,
          agent: {
            meta: { name: "implement", description: "Implement the change" },
            instructions: "Update the billing code.",
            digest: `sha256:${"a".repeat(64)}`,
          },
          harness: "claude-code",
          permissions: "workspace_write",
          runner: { name: "default", spec: {} },
          pool: { name: "dev", spec: { providers: [{ type: "local", isolation: "direct" }] } },
          workItem: {
            id: "w_demoagent",
            title: "Update the billing code",
            requester: OWNER,
            domain: "software",
            source: { type: "web" },
            repo: "acme/billing",
            createdAt: new Date(NOW).toISOString(),
          },
          repo: {
            slug: "acme/billing",
            cloneUrl: "https://github.example/acme/billing.git",
            baseRef: "main",
            baseSha: "b".repeat(40),
          },
          inputs: [],
          outputs: [],
          limits: {},
          context: {
            pack: {
              items: [
                { source: "pinned", id: "work-item", title: "Work item", text: "Work item text" },
                {
                  source: "record",
                  id: "ctx_coding",
                  revision,
                  title: "Coding",
                  text: `Prompt body ${revision}`,
                },
              ],
            },
          },
        },
      };
      await records.granted(record);
    }
    const response = await request(route);
    expect(response.status).toBe(200);
    const detail = (await response.json()) as { contextProvenance?: AttemptContextProvenance[] };
    expect(detail.contextProvenance).toEqual([
      {
        stage: first,
        leaseId: "r_demoagent:implement:1:g1e1",
        records: [{ id: "ctx_coding", revision: 1 }],
      },
      {
        stage: retry,
        leaseId: "r_demoagent:implement:2:g1e2",
        records: [{ id: "ctx_coding", revision: 2 }],
      },
    ]);

    const demo = await demoTeam(NOW, OWNER, store, source);
    const restricted = demoApp({
      demo,
      source: { ...source, restrictedRun: (id) => id === runId },
    });
    const denied = await restricted.request(route);
    expect(denied.status).toBe(404);
    expect(await denied.json()).not.toHaveProperty("contextProvenance");
  } finally {
    await source.close();
    await store.close();
  }
});
