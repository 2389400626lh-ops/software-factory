// TEAM_API_ROUTES.context and contextRecord (P2-38) over P2-28's context service on a memory
// store. Synthetic records, per schemas/v1beta1/events.schema.json's context events.
import {
  type ContextRecordResponse,
  type ContextSearchResponse,
  type ContextWriteResponse,
  TEAM_API_ROUTES,
} from "@agentrail/contracts";
import { afterEach, describe, expect, it } from "vitest";
import { contextDomain, contextReader, contextService } from "../../context/src/index.ts";
import { engine } from "../../core/src/index.ts";
import { memoryStore } from "../../workflow/src/index.ts";
import { ALICE, soloApp, type TeamApp, teamApp, teamDirectory } from "./team-app.ts";

const NOW = Date.parse("2026-11-27T09:00:00.000Z");
const record = (id: string) => TEAM_API_ROUTES.contextRecord.replace(":id", id);
const note = (title: string, body = "Use the ledger's own clock.", tags = ["ledger"]) => ({
  kind: "note",
  content: { scope: { level: "team" as const }, title, body, tags },
});

function contextHarness() {
  const store = memoryStore();
  const core = engine(store, "team", contextDomain(), () => NOW);
  const service = contextService({
    handle: core.handle,
    reader: contextReader(store),
    clock: () => NOW,
  });
  return { service };
}

const open: TeamApp[] = [];
afterEach(() => {
  while (open.length) open.pop()?.close();
});
async function setup(role: Parameters<typeof teamDirectory>[0] = "requester") {
  const ctx = contextHarness();
  const app = await teamApp({ context: { service: ctx.service } }, teamDirectory(role));
  open.push(app);
  return { ...app, service: ctx.service };
}

describe("context routes", () => {
  it("answer 404 in solo mode and before the directory exists", async () => {
    const solo = soloApp({ context: { service: contextHarness().service } });
    expect((await solo(TEAM_API_ROUTES.context)).status).toBe(404);
    expect((await solo(TEAM_API_ROUTES.context, "POST", note("A note"))).status).toBe(404);
    expect((await solo(record("ctx_1"))).status).toBe(404);
    const early = await teamApp({ context: { service: contextHarness().service } }, null);
    open.push(early);
    expect((await early.owner(TEAM_API_ROUTES.context)).status).toBe(404);
    // Without the service, team mode answers 404 too.
    const off = await teamApp();
    open.push(off);
    expect((await off.peer(TEAM_API_ROUTES.context)).status).toBe(404);
  });

  it("creates, reads, revises and retires a record, guarded by the digest read", async () => {
    const h = await setup();
    const created = await h.peer(TEAM_API_ROUTES.context, {
      method: "POST",
      body: note("Ledger clock"),
      headers: { "idempotency-key": "key-1" },
    });
    expect(created.status).toBe(201);
    const first = (await created.json()) as ContextWriteResponse;
    expect(first.revision).toBe(1);
    expect(first.digest).toMatch(/^sha256:[0-9a-f]{64}$/);
    // The same key names the same record and writes nothing new.
    const again = await h.peer(TEAM_API_ROUTES.context, {
      method: "POST",
      body: note("Ledger clock"),
      headers: { "idempotency-key": "key-1" },
    });
    expect(await again.json()).toEqual(first);

    const read = (await (await h.peer(record(first.recordId))).json()) as ContextRecordResponse;
    expect(read.record).toMatchObject({
      id: first.recordId,
      kind: "note",
      status: "active",
      digest: first.digest,
      created: { by: `user:${ALICE}` },
      supersededBy: [],
      content: { title: "Ledger clock" },
    });
    expect(read.record.created.runId).toBeUndefined();
    expect(read.revisions).toHaveLength(1);

    const revised = await h.peer(record(first.recordId), {
      method: "POST",
      body: {
        kind: "revise",
        expect: first.digest,
        content: { ...note("Ledger clock").content, body: "Use the coordinator's clock." },
      },
    });
    expect(revised.status).toBe(200);
    const second = (await revised.json()) as ContextWriteResponse;
    expect(second.revision).toBe(2);

    // A writer who read the first revision is refused, and told the current digest.
    const stale = await h.peer(record(first.recordId), {
      method: "POST",
      body: { kind: "retire", expect: first.digest },
    });
    expect(stale.status).toBe(409);
    expect(await stale.json()).toMatchObject({
      ok: false,
      code: "stale_revision",
      current: second.digest,
    });

    const retired = await h.peer(record(first.recordId), {
      method: "POST",
      body: { kind: "retire", expect: second.digest, reason: "Moved to a convention." },
    });
    expect(retired.status).toBe(200);
    const after = (await (await h.peer(record(first.recordId))).json()) as ContextRecordResponse;
    expect(after.record).toMatchObject({
      status: "retired",
      retiredReason: "Moved to a convention.",
    });
    expect(after.revisions.map((r) => r.status)).toEqual(["active", "active", "retired"]);
  });

  it("answers a delayed create and its retry with their own revision after another writer edits it", async () => {
    const { service } = contextHarness();
    const committed = Promise.withResolvers<string>();
    const resume = Promise.withResolvers<void>();
    const app = await teamApp(
      {
        context: {
          service: {
            ...service,
            async create(by, record) {
              const result = await service.create(by, record);
              committed.resolve(result.recordId);
              await resume.promise;
              return result;
            },
          },
        },
      },
      teamDirectory("requester"),
    );
    open.push(app);
    const create = () =>
      app.peer(TEAM_API_ROUTES.context, {
        method: "POST",
        body: note("First"),
        headers: { "idempotency-key": "delayed" },
      });
    const pending = create();
    const id = await committed.promise;
    const first = await service.get(id);
    if (!first) throw Error("missing committed create");
    const revise = (expect: string, title: string, key: string) =>
      app.owner(record(id), {
        method: "POST",
        headers: { "idempotency-key": key },
        body: { kind: "revise", expect, content: note(title).content },
      });
    const second = (await (
      await revise(first.digest, "Second", "edit")
    ).json()) as ContextWriteResponse;
    resume.resolve();
    for (const response of [await pending, await create()]) {
      expect(response.status).toBe(201);
      expect(await response.json()).toEqual({ recordId: id, digest: first.digest, revision: 1 });
    }
    expect(second.revision).toBe(2);
    const same = await revise(second.digest, "Second", "same");
    expect(await same.json()).toEqual(second);
    const third = (await (
      await revise(second.digest, "Third", "another")
    ).json()) as ContextWriteResponse;
    expect(third.revision).toBe(3);
    expect(await (await revise(first.digest, "Second", "edit")).json()).toEqual(second);
    expect(await (await revise(second.digest, "Second", "same")).json()).toEqual(second);
    const reverted = await revise(third.digest, "Second", "revert");
    expect(await reverted.json()).toMatchObject({ revision: 4, digest: second.digest });
    const ambiguous = await revise(second.digest, "Second", "same");
    expect(ambiguous.status).toBe(409);
    expect(await ambiguous.json()).toMatchObject({
      code: "stale_revision",
      current: second.digest,
    });
    // State-changing commands still have their own immutable event after a revert.
    expect(await (await revise(first.digest, "Second", "edit")).json()).toEqual(second);
  });

  it("checks each write against the permission its kind takes", async () => {
    const h = await setup("viewer");
    const refused = await h.peer(TEAM_API_ROUTES.context, { method: "POST", body: note("No") });
    expect(refused.status).toBe(403);
    expect(await refused.json()).toMatchObject({ code: "role_required", needs: ["requester"] });
    // Reading needs only `read`.
    expect((await h.peer(TEAM_API_ROUTES.context)).status).toBe(200);

    h.role("requester");
    const convention = {
      kind: "convention",
      content: { scope: { level: "team" }, title: "Conventional commits", body: "Always." },
    };
    const denied = await h.peer(TEAM_API_ROUTES.context, { method: "POST", body: convention });
    expect(denied.status).toBe(403);
    expect(await denied.json()).toMatchObject({ needs: ["maintainer"] });
    const summary = { kind: "run_summary", content: { ...note("x").content, runId: "r_abc" } };
    expect((await h.peer(TEAM_API_ROUTES.context, { method: "POST", body: summary })).status).toBe(
      403,
    );

    // The owner (admin) may write a convention; a requester may not revise it.
    const owned = await h.owner(TEAM_API_ROUTES.context, { method: "POST", body: convention });
    expect(owned.status).toBe(201);
    const { recordId, digest } = (await owned.json()) as ContextWriteResponse;
    const revise = await h.peer(record(recordId), {
      method: "POST",
      body: { kind: "revise", expect: digest, content: { ...convention.content, body: "Never." } },
    });
    expect(revise.status).toBe(403);
    expect(await revise.json()).toMatchObject({ needs: ["maintainer"] });
  });

  it("refuses malformed writes, and records the engine's own refusals", async () => {
    const h = await setup();
    const post = (body: unknown) => h.peer(TEAM_API_ROUTES.context, { method: "POST", body });
    expect((await post({ kind: "memo", content: note("x").content })).status).toBe(400);
    expect((await post({ kind: "note" })).status).toBe(400);
    const invalid = await post({ kind: "note", content: { scope: { level: "team" }, title: "" } });
    expect(invalid.status).toBe(400);
    expect(await invalid.json()).toMatchObject({ code: "invalid_record" });
    expect((await h.peer(record("ctx_missing"))).status).toBe(404);
    expect((await h.peer(record("../etc"))).status).toBe(404);
    const unknown = await h.peer(record("ctx_missing"), {
      method: "POST",
      body: { kind: "retire", expect: `sha256:${"0".repeat(64)}` },
    });
    expect(unknown.status).toBe(404);
    const bad = await h.peer(record("ctx_missing"), {
      method: "POST",
      body: { kind: "retire", expect: "latest" },
    });
    expect(bad.status).toBe(400);
    const wrong = await h.peer(TEAM_API_ROUTES.context, { method: "DELETE" });
    expect(wrong.status).toBe(405);
  });

  it("searches with the contract's query, a page at a time", async () => {
    const h = await setup();
    for (const title of ["Ledger clock", "Ledger budget", "Billing retries"]) {
      const tags = title.startsWith("Ledger") ? ["ledger"] : ["billing"];
      const response = await h.peer(TEAM_API_ROUTES.context, {
        method: "POST",
        body: note(title, `${title}: details.`, tags),
      });
      expect(response.status).toBe(201);
    }
    const search = async (query: string) =>
      (await (await h.peer(`${TEAM_API_ROUTES.context}?${query}`)).json()) as ContextSearchResponse;
    const page = await search("q=ledger&kind=note&tag=ledger&limit=1");
    expect(page.hits).toHaveLength(1);
    expect(page.hits[0]).toMatchObject({
      kind: "note",
      tags: ["ledger"],
      scope: { level: "team" },
    });
    expect(page.hits[0]).not.toHaveProperty("content");
    expect(page.next).toBeDefined();
    const rest = await search(`q=ledger&kind=note&tag=ledger&limit=1&cursor=${page.next}`);
    expect(rest.hits).toHaveLength(1);
    expect(rest.next).toBeUndefined();
    expect((await search("level=team")).hits).toHaveLength(3);
    for (const query of ["limit=101", "limit=0", "kind=memo", "level=org", "retired=yes", "x=1"])
      expect((await h.peer(`${TEAM_API_ROUTES.context}?${query}`)).status).toBe(400);
  });

  it("shows an agent's record as the agent's, with its run", async () => {
    const h = await setup();
    const written = await h.service.create(
      { key: "agent-1", actor: { kind: "agent", runId: "r_run1", harness: "claude-code" } },
      { kind: "note", content: { ...note("Flaky test").content, runId: "r_run1" } },
    );
    expect(written.ok).toBe(true);
    const read = (await (await h.peer(record(written.recordId))).json()) as ContextRecordResponse;
    expect(read.record.created).toMatchObject({ by: "agent:claude-code", runId: "r_run1" });
    expect(read.revisions[0]?.written.runId).toBe("r_run1");
    const hits = (await (
      await h.peer(`${TEAM_API_ROUTES.context}?run=r_run1`)
    ).json()) as ContextSearchResponse;
    expect(hits.hits[0]).toMatchObject({ runId: "r_run1", written: { runId: "r_run1" } });
  });
});
