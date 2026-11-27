// `wireContext` (P2-38): the context domain composed into the workflow engine beside the run
// domain and the directory, and into the replica's engine. Synthetic directory and context
// commands, per ADR-0015 and schemas/v1beta1/events.schema.json.
import type { Actor, ContextRecordContent, EventEnvelope, Role } from "@agentrail/contracts";
import { composeDomains, type Domain, engine, type Json, type Views } from "@agentrail/core";
import {
  memoryBlobStore,
  memoryStore,
  SIMULATED,
  simpleApprovalPolicies,
  simpleBudgetPolicy,
  workflowEngine,
} from "@agentrail/workflow";
import { describe, expect, it } from "vitest";
import { replicaDomain, replicaRoutes } from "../src/replica.ts";
import { replicaContext, wireContext } from "../src/up-context.ts";
import { teamDirectory } from "../src/up-serve-workers.ts";

const NOW = Date.parse("2026-11-27T09:00:00.000Z");
const OWNER = "sam.owner";
const ALICE = "alice.chen";
const aliceTailnet = { kind: "tailnet", id: "2", login: "alice" } as const;
const owner: Actor = { kind: "user", id: OWNER };
const alice: Actor = { kind: "user", id: ALICE };
const agent: Actor = { kind: "agent", runId: "r_run1", harness: "claude-code" };
const content = (
  title: string,
  extra: Partial<ContextRecordContent> = {},
): ContextRecordContent => ({
  scope: { level: "team" },
  title,
  body: `${title}.`,
  ...extra,
});

const MINI = { coordinator: "mini", key: "test-key-mini" };
const AUTHORITY = { epoch: 1, ...MINI, writer: "workflow", how: "initial" } as const;

function factory(team: boolean, core?: { identity: typeof MINI }) {
  const store = memoryStore();
  const context = wireContext({ store, clock: () => NOW });
  const workflow = workflowEngine({
    store,
    node: "workflow",
    blobs: memoryBlobStore(),
    approvals: simpleApprovalPolicies(),
    budget: simpleBudgetPolicy(),
    effectors: [],
    identity: { owner: SIMULATED.owner, agent: SIMULATED.agent },
    clock: () => NOW,
    domains: context.domains,
    ...(team ? { directory: teamDirectory } : {}),
    ...(core ? { core } : {}),
  });
  const service = context.attach(workflow.core.handle);
  let n = 0;
  async function directory(body: Record<string, unknown>, actor: Actor = owner) {
    const result = await workflow.core.handle({
      key: `dir-${++n}`,
      stream: "directory",
      actor,
      body: { ...body, authenticatedBy: { kind: "owner_socket" } } as never,
    });
    expect(result.ok).toBe(true);
  }
  return {
    store,
    workflow,
    context,
    service,
    directory,
    key: () => `k-${++n}`,
    async initialize(role: Role) {
      await directory(
        { kind: "initialize", id: OWNER, github: { kind: "github", login: "sam", id: 1001 } },
        owner,
      );
      await directory({
        kind: "add_user",
        user: { id: ALICE, roles: [role], identities: [aliceTailnet] },
      });
    },
    setRole: (role: Role) => directory({ kind: "set_roles", id: ALICE, roles: [role] }),
  };
}

describe("wireContext", () => {
  it("attaches one service over one reader", () => {
    const f = factory(false);
    expect(f.context.attach(f.workflow.core.handle)).toBe(f.service);
    expect(f.context.domains.map((d) => d.prefix)).toEqual(["context:"]);
  });

  it("writes context beside runs in solo mode, by the domain's own rules", async () => {
    const f = factory(false);
    const created = await f.service.create(
      { key: f.key(), actor: alice },
      { kind: "convention", content: content("Conventional commits") },
    );
    expect(created.ok).toBe(true);
    expect((await f.service.get(created.recordId))?.kind).toBe("convention");
    // An agent writes notes of its own run only.
    const own = await f.service.create(
      { key: f.key(), actor: agent },
      { kind: "note", content: content("Flaky test", { runId: "r_run1" }) },
    );
    expect(own.ok).toBe(true);
    const other = await f.service.create(
      { key: f.key(), actor: agent },
      { kind: "convention", content: content("Agents rule") },
    );
    expect(other).toMatchObject({ ok: false, error: "not_allowed" });
    // The run engine still reads its own projections.
    expect(await f.workflow.active()).toEqual([]);
  });

  it("checks a person's write with the directory, on the proof the edge authenticated", async () => {
    const f = factory(true);
    await f.initialize("requester");
    const proof = aliceTailnet;
    const note = await f.service.create(
      { key: f.key(), actor: alice, authenticatedBy: proof },
      { kind: "note", content: content("Ledger clock") },
    );
    expect(note.ok).toBe(true);
    const convention = await f.service.create(
      { key: f.key(), actor: alice, authenticatedBy: proof },
      { kind: "convention", content: content("Conventional commits") },
    );
    expect(convention).toMatchObject({ ok: false, error: "not_allowed" });
    // No proof, or a proof that names someone else, proves nothing.
    const bare = await f.service.create(
      { key: f.key(), actor: alice },
      { kind: "note", content: content("No proof") },
    );
    expect(bare).toMatchObject({ ok: false, error: "not_allowed" });
    const borrowed = await f.service.create(
      { key: f.key(), actor: alice, authenticatedBy: { kind: "owner_socket" } },
      { kind: "note", content: content("Borrowed") },
    );
    expect(borrowed).toMatchObject({ ok: false, error: "not_allowed" });
    // The owner, as admin, writes a convention through the owner socket.
    const owned = await f.service.create(
      { key: f.key(), actor: owner, authenticatedBy: { kind: "owner_socket" } },
      { kind: "convention", content: content("Conventional commits") },
    );
    expect(owned.ok).toBe(true);

    // A role revoked after the edge authenticated counts: the engine reads the directory's row
    // in the command's own transaction.
    const record = await f.service.get(note.recordId);
    await f.setRole("viewer");
    const revised = await f.service.revise(
      { key: f.key(), actor: alice, authenticatedBy: proof },
      note.recordId,
      record?.digest ?? "sha256:",
      content("Ledger clock", { body: "Changed." }),
    );
    expect(revised).toMatchObject({ ok: false, error: "not_allowed" });

    // An agent keeps the domain's rules in team mode.
    const agentNote = await f.service.create(
      { key: f.key(), actor: agent },
      { kind: "note", content: content("Agent note", { runId: "r_run1" }) },
    );
    expect(agentNote.ok).toBe(true);
  });

  it("lets a replica ingest the coordinator's context commits, and read them", async () => {
    const f = factory(true, { identity: MINI });
    await f.initialize("requester");
    const created = await f.service.create(
      { key: f.key(), actor: alice, authenticatedBy: aliceTailnet },
      { kind: "note", content: content("Replicated note") },
    );
    expect(created.ok).toBe(true);
    const page = await f.workflow.core.commits(undefined, 10_000, Number.MAX_SAFE_INTEGER);
    if ("error" in page) throw new Error(page.error);
    const commits = page.commits;
    const follow = async (domain: Domain<Json, Views>) => {
      const copy = memoryStore();
      const replica = engine(copy, "copy", domain, () => NOW, { role: "replica" });
      expect((await replica.follow(AUTHORITY)).ok).toBe(true);
      const results = [];
      for (const commit of commits) results.push(await replica.ingestCommit(commit, "mini"));
      return { copy, replica, results };
    };
    const stream = `context:record:${created.recordId}`;
    const coordinatorRow = ((await f.workflow.core.projections(stream)) as Views).contextRecord;
    expect(coordinatorRow).toMatchObject({ recordId: created.recordId, revision: 1 });

    // Without the context domain the run domain (prefix "") takes the event as any catalog
    // event, so the copy has no context row: its projections are not the coordinator's.
    const old = await follow(
      composeDomains(replicaRoutes().filter((r) => r.prefix !== "context:")),
    );
    expect(old.results.every((r) => r.ok)).toBe(true);
    expect((await old.replica.projections(stream)).contextRecord).toBeUndefined();

    const { copy, replica, results } = await follow(replicaDomain());
    expect(results.every((r) => r.ok)).toBe(true);
    expect((await replica.projections(stream)).contextRecord).toEqual(coordinatorRow);
    // A replica's reads over its own copy; its writes are refused.
    const reads = replicaContext(copy);
    expect((await reads.get(created.recordId))?.content.title).toBe("Replicated note");
    const write = await reads.create(
      { key: "k", actor: alice },
      { kind: "note", content: content("Nope") },
    );
    expect(write).toMatchObject({ ok: false, error: "not-authority" });
  });
});
