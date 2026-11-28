/**
 * `factory explain <run>` shows the team policy a run was compiled under and what its floors
 * raised (ADR-0019 §4, P2-49): the policy's version and digest from `run.created`, and each
 * `RunConfig.floors` entry from the run's compiled configuration in `factory up`'s blob store.
 *
 * Through a team's `factory up` in process: an owner sets a policy whose gate floor raises every
 * `command` gate to `hard_mandatory`, a run starts under it, and the coordinator stops before
 * `explain` reads its state directory. No agent runs.
 */
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { TEAM_API_ROUTES } from "@agentrail/contracts";
import { send } from "@agentrail/net";
import { openSqlite } from "@agentrail/store";
import { afterEach, describe, expect, it } from "vitest";
import { type Explanation, explain } from "../src/explain.ts";
import { OWNER_SOCKET_HEADERS, postOwner } from "../src/team-client.ts";
import { allEvents, type Checkout, checkout, OWNER, SLUG } from "./wave4/support.ts";

const sqliteOpen = (
  process.versions.bun
    ? await import("@agentrail/store/sqlite-bun")
    : await import("@agentrail/store/sqlite-node")
).open;

const made: Checkout[] = [];
afterEach(async () => {
  for (const c of made.splice(0)) await c.dispose();
});

// One advisory command gate on the agent stage: the policy's floor raises it.
const WORKFLOW = `apiVersion: factory/v1beta1
kind: WorkflowTemplate
metadata: { name: acme.triage, version: 1 }
spec:
  artifacts: { change: { type: git/change } }
  gates:
    lint: { kind: command, run: "true", enforcement: advisory }
  stages:
    - id: implement
      kind: agent
      agent: implement
      permissions: workspace_write
      outputs: [change]
      gates: [lint]
`;

const POLICY = {
  apiVersion: "factory/v1beta1",
  kind: "TeamPolicy",
  spec: { floors: { gates: [{ kind: "command", enforcement: "hard_mandatory" }] } },
};

async function owner(socketPath: string, method: "PUT", path: string, body: unknown) {
  const r = await send({
    socketPath,
    method,
    path,
    headers: { ...OWNER_SOCKET_HEADERS, "content-type": "application/json" },
    body: JSON.stringify(body),
    timeoutMs: 30_000,
  });
  if (!r.ok) throw new Error(r.error.message);
  return { status: r.value.status, json: JSON.parse(new TextDecoder().decode(r.value.body)) };
}

async function explained(c: Checkout, runId: string, json: boolean) {
  let out = "";
  let err = "";
  const code = await explain(
    { subject: runId, dir: c.checkout, stateDir: c.stateDir, json },
    {
      openStore: (path, options) => openSqlite(sqliteOpen, path, options),
      cwd: c.checkout,
      out: (text) => {
        out += text;
      },
      err: (text) => {
        err += text;
      },
    },
  );
  return { code, out, err };
}

describe("factory explain <run> under a team policy (P2-49)", () => {
  it("shows which floor raised which value, with the policy's version", async () => {
    const c = await checkout({ short: true, files: { "workflows/acme.yaml": WORKFLOW } });
    made.push(c);
    const started = await c.start({ team: true });
    const socket = join(c.stateDir, "owner.sock");
    expect(
      await postOwner(socket, TEAM_API_ROUTES.users, {
        kind: "initialize",
        id: "tester.owner",
        github: { kind: "github", login: OWNER, id: 4242 },
      }),
    ).toMatchObject({ ok: true, value: { status: 202 } });
    const set = await owner(socket, "PUT", TEAM_API_ROUTES.teamPolicy, {
      expect: 0,
      policy: POLICY,
    });
    expect(set).toMatchObject({ status: 200, json: { version: 1 } });
    const submitted = await started.agents?.coordinator.submitWorkItem({
      title: "Work under policy",
      source: { type: "factory.web", deliveryId: "p2-49-explain" },
      dedupeKey: "manual:p2-49-explain",
      requester: { kind: "user", id: "tester.owner" },
      repo: SLUG,
      workflow: "acme.triage",
    } as never);
    if (!submitted?.ok) throw new Error(JSON.stringify(submitted));
    const runId = submitted.value.runId;
    const created = (await allEvents(started)).find(
      (e) => e.type === "run.created" && e.payload.runId === runId,
    );
    expect(created?.payload).toMatchObject({ teamPolicy: { version: 1, digest: set.json.digest } });
    await started.close();

    const asJson = await explained(c, runId, true);
    expect(asJson.err).toBe("");
    expect(asJson.code).toBe(0);
    const report = JSON.parse(asJson.out) as Explanation;
    expect(report.run?.teamPolicy).toEqual({ version: 1, digest: set.json.digest });
    expect(report.run?.floors).toEqual([
      expect.objectContaining({
        floor: "gates.enforcement",
        subject: "lint",
        from: "advisory",
        to: "hard_mandatory",
        file: ".factory/workflows/acme.yaml",
      }),
    ]);

    const text = await explained(c, runId, false);
    expect(text.code).toBe(0);
    expect(text.out).toContain(`Compiled under team policy v1 (${set.json.digest}).`);
    expect(text.out).toMatch(
      /lint: advisory in \.factory\/workflows\/acme\.yaml#\S+, raised to hard_mandatory by team policy v1 \(floor gates\.enforcement\)/,
    );

    // Without the run's compiled configuration, explain says it can't show the floors.
    await rm(join(c.stateDir, "evidence"), { recursive: true, force: true });
    const without = await explained(c, runId, false);
    expect(without.code).toBe(0);
    expect(without.out).toContain("which floors raised which values can't be shown");
  }, 90_000);

  it("says a solo run was compiled under no team policy", async () => {
    const c = await checkout({ files: { "workflows/acme.yaml": WORKFLOW } });
    made.push(c);
    const started = await c.start();
    const submitted = await started.agents?.coordinator.submitWorkItem({
      title: "Solo work",
      source: { type: "factory.web", deliveryId: "p2-49-solo" },
      dedupeKey: "manual:p2-49-solo",
      requester: { kind: "user", id: OWNER },
      repo: SLUG,
      workflow: "acme.triage",
    } as never);
    if (!submitted?.ok) throw new Error(JSON.stringify(submitted));
    await started.close();
    const r = await explained(c, submitted.value.runId, true);
    expect(r.code).toBe(0);
    const report = JSON.parse(r.out) as Explanation;
    expect(report.run).toMatchObject({ teamPolicy: null, floors: [] });
    expect((await explained(c, submitted.value.runId, false)).out).toContain(
      "Compiled under no team policy.",
    );
  }, 90_000);
});
