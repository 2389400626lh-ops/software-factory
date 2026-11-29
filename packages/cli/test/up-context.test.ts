// `wireContext` (P2-38): the context domain composed into the workflow engine beside the run
// domain and the directory, and into the replica's engine. Synthetic directory and context
// commands, per ADR-0015 and schemas/v1beta1/events.schema.json.
import type { Actor, ContextRecordContent, EventEnvelope, Role } from "@agentrail/contracts";
import { composeDomains, type Domain, engine, type Json, type Views } from "@agentrail/core";
import { FILTERED_BOOTSTRAP_STREAM, filteredBootstrapDomain, SYNC_PREFIX } from "@agentrail/sync";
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
import { coordinatorFiltered } from "../src/up-filtered.ts";
import { directoryNow, teamDirectory } from "../src/up-serve-workers.ts";

const NOW = Date.parse("2026-11-27T09:00:00.000Z");
const OWNER = "sam.owner";
const ALICE = "alice.chen";
const aliceTailnet = { kind: "tailnet", id: "2", login: "alice" } as const;
const owner = { kind: "user", id: OWNER } as const;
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
  const blobs = memoryBlobStore();
  const context = wireContext({
    store,
    clock: () => NOW,
    ...(team && {
      restricted: {
        blobs,
        directory: directoryNow(store, owner),
        credentials: () => ["test-token-context-probe"],
      },
    }),
  });
  const workflow = workflowEngine({
    store,
    node: "workflow",
    blobs,
    approvals: simpleApprovalPolicies(),
    budget: simpleBudgetPolicy(),
    effectors: [],
    identity: { owner: SIMULATED.owner, agent: SIMULATED.agent },
    clock: () => NOW,
    domains: [
      ...context.domains,
      ...(team
        ? [{ prefix: FILTERED_BOOTSTRAP_STREAM, domain: filteredBootstrapDomain(() => false) }]
        : []),
    ],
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
  it("journals only an opaque revision for a restricted note, and resolves bytes for its authorized reader", async () => {
    const f = factory(true);
    await f.initialize("maintainer");
    const by = { key: f.key(), actor: alice, authenticatedBy: aliceTailnet };
    const secret = await f.service.create(by, {
      kind: "note",
      sensitivity: "restricted",
      content: content("test-token-context-probe"),
    });
    expect(secret).toMatchObject({ ok: false, error: "invalid_record" });
    const result = await f.service.create(
      { ...by, key: f.key() },
      { kind: "note", sensitivity: "restricted", content: content("Private release notes") },
    );
    expect(result.ok).toBe(true);
    const journal = await f.store.transaction((tx) => tx.history());
    expect(journal.at(-1)).toMatchObject({ type: "context.record_created", typeVersion: 2 });
    expect(JSON.stringify(journal)).not.toContain("Private release notes");
    expect(JSON.stringify((await f.service.view(async () => false)).records())).not.toContain(
      "Private release notes",
    );
    expect(JSON.stringify((await f.service.view(async () => true)).records())).toContain(
      "Private release notes",
    );
    await f.setRole("viewer");
    expect(
      await f.service.create(
        { ...by, key: f.key() },
        { kind: "note", sensitivity: "restricted", content: content("Revoked") },
      ),
    ).toMatchObject({ ok: false, error: "not_allowed" });
  });
  it("bootstraps a fixed-view peer at a journal cut and rechecks its directory grant on the next page", async () => {
    const f = factory(true, { identity: MINI });
    await f.initialize("viewer");
    const peer = {
      transport: "https",
      node: "reader",
      key: "sha256:" + "a".repeat(64),
      roles: ["filtered_replica"],
    } as const;
    await f.directory({
      kind: "join_node",
      expires: NOW + 10000,
      binding: {
        node: peer.node,
        key: peer.key,
        role: "filtered_replica",
        pools: [],
        tags: [],
        userId: ALICE,
      },
    });
    const routes = coordinatorFiltered(f.workflow, MINI.coordinator, owner);
    const req = {
      method: "POST",
      path: SYNC_PREFIX + "/hello",
      headers: {},
      signal: new AbortController().signal,
      body: Buffer.from(
        JSON.stringify({
          roles: ["filtered_replica"],
          protocol: 1,
          version: "1",
          clock: Date.now(),
        }),
      ),
    };
    const hello = () => routes({ ...peer, roles: [...peer.roles] }, req);
    const r = await hello();
    expect(r.status).toBe(200);
    expect(JSON.parse(new TextDecoder().decode(r.body)).value).toMatchObject({
      node: MINI.coordinator,
      granted: ["filtered_replica"],
      filteredHead: { seq: expect.any(Number) },
    });
    await f.directory({ kind: "deactivate_user", id: ALICE, reason: "removed from team" });
    expect((await hello()).status).toBe(403);
  });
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
