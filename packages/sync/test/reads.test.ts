// What a read replica answers, and to whom (ADR-0013 "Who may replicate", "A replica's
// baseline"; ADR-0015 "Event disclosure"; re-check problem 9): only its owner's socket or
// session, nothing before it holds `start`, no actions, and each event as the viewer may see it
// at the moment it is sent, on an open stream too.
import type { EventDisclosureRule, EventEnvelope } from "@agentrail/contracts";
import type { Command, Domain, Json } from "@agentrail/core";
import { describe, expect, it } from "vitest";
import { toy } from "../../core/test/toy.ts";
import { phase1 } from "../../store/test/phase1.ts";
import {
  discloseEvent,
  type LogCommit,
  type LogPage,
  replicaReads,
  SYNC_ROUTES,
  type ViewerRights,
} from "../src/index.ts";
import { body, inWorld, until, type World } from "./support.ts";

const TIMEOUT = 30_000;

/** ADR-0015's disclosure table. P2-03 will export it; P2-21 applies it on the coordinator. */
const DISCLOSURE: EventDisclosureRule[] = [
  { type: "user.identity_bound", withoutRestricted: "omitted" },
  { type: "user.identity_unbound", withoutRestricted: "omitted" },
  { type: "directory.initialized", withoutRestricted: "identities_removed" },
  { type: "user.added", withoutRestricted: "identities_removed" },
];

describe("a replica's reads", () => {
  it(
    "answers 503 replica_syncing until it holds start, then reads; only to its owner's socket or session; never an action",
    () =>
      phase1("sqlite", (open) =>
        inWorld(
          async (w) => {
            const status = { state: "copying", coordinator: "test" } as const;
            const reads = replicaReads({
              node: "laptop",
              log: {
                baseline: () => w.log.baseline(),
                authority: () => w.log.authority(),
              },
              status: () => status,
              coordinatorUrl: "http://test.factory.internal:8787",
              disclosure: DISCLOSURE,
            });
            const read = { via: "owner_socket", method: "GET" } as const;
            const syncing = {
              ok: false,
              status: 503,
              body: {
                ok: false,
                code: "replica_syncing",
                coordinator: { node: "test", url: "http://test.factory.internal:8787" },
              },
            };

            // The replica's first page hasn't arrived: it follows no one, and still says where
            // the coordinator is.
            expect(await reads.admit(read)).toMatchObject(syncing);
            expect(await reads.node()).toEqual({
              id: "laptop",
              role: "replica",
              coordinator: "test",
              coordinatorUrl: "http://test.factory.internal:8787",
              baseline: "copying",
            });

            // Copy the migrated Phase 1 store one commit at a time, as the replicator does.
            const hello = await w.transport.request(w.address, {
              method: "POST",
              path: SYNC_ROUTES.hello,
              body: new TextEncoder().encode(
                JSON.stringify({ protocol: 1, version: "0", roles: ["replica"], clock: w.clock() }),
              ),
            });
            if (!hello.ok) throw new Error(hello.error.message);
            const welcome = body<{ value: { authority: unknown } }>(hello.value).value;
            expect((await w.log.follow(welcome.authority as never)).ok).toBe(true);
            const next = async () => {
              const last = await w.log.last();
              const after = last
                ? `&after=${encodeURIComponent(`${last.writer}:${last.seq}`)}&chain=${encodeURIComponent(last.chain)}`
                : "";
              const answer = await w.transport.request(w.address, {
                method: "GET",
                path: `${SYNC_ROUTES.log}?limit=1${after}`,
              });
              if (!answer.ok) throw new Error(answer.error.message);
              const page = body<{ value: LogPage }>(answer.value).value;
              const commit = page.commits[0] as LogCommit;
              expect(await w.log.ingest(commit, "test")).toEqual({ ok: true, inserted: true });
              return commit;
            };
            for (let seq = 1; seq <= 8; seq++) {
              expect((await next()).legacy).toBe(true);
              // Holding part of Phase 1's history is holding none of it, for a reader.
              expect(await reads.admit(read), `after commit ${seq}`).toMatchObject(syncing);
              expect(await reads.admit({ via: "owner_session", method: "GET" })).toMatchObject(
                syncing,
              );
              expect((await reads.node()).baseline).toBe("copying");
            }
            // Health is the one route that answers meanwhile: it carries the banner.
            expect(await reads.admit({ ...read, health: true })).toEqual({
              ok: true,
              via: "owner_socket",
            });

            expect((await next()).authority?.kind).toBe("start");
            expect(await reads.admit(read)).toEqual({ ok: true, via: "owner_socket" });
            expect(await reads.admit({ via: "owner_session", method: "HEAD" })).toEqual({
              ok: true,
              via: "owner_session",
            });
            expect(await reads.node()).toMatchObject({
              role: "replica",
              coordinator: "test",
              epoch: 1,
              baseline: "complete",
            });

            // Plain loopback proves nothing, and a replica never serves the tailnet: before
            // and after the baseline, whatever the route.
            for (const via of [undefined, "loopback", "tailnet", "github_session"] as const)
              for (const method of ["GET", "POST"])
                for (const health of [false, true])
                  expect(
                    await reads.admit({ ...(via ? { via } : {}), method, health }),
                    `${via} ${method}`,
                  ).toMatchObject({
                    ok: false,
                    status: 401,
                    body: { ok: false, code: "unauthenticated" },
                  });
            // No actions, for the owner either: the coordinator is where to act.
            for (const method of ["POST", "PUT", "DELETE", "PATCH"])
              expect(await reads.admit({ via: "owner_socket", method })).toMatchObject({
                ok: false,
                status: 403,
                body: { code: "read_only_replica", coordinator: { node: "test" } },
              });
          },
          {
            openCoordinator: open,
            coordinatorNode: "test",
            domain: toy as unknown as Domain<never, never>,
            engineOptions: {},
          },
        ),
      ),
    TIMEOUT,
  );

  it("shows the replicator's progress in the banner", async () => {
    await inWorld(async (w) => {
      const run = w.replicate();
      await until(() => run.status().state === "tailing", "tailing");
      const reads = replicaReads({
        node: "laptop",
        log: w.log,
        status: run.status,
        disclosure: DISCLOSURE,
      });
      expect(await reads.node()).toEqual({
        id: "laptop",
        role: "replica",
        coordinator: "mini",
        epoch: 1,
        syncedAt: new Date(100).toISOString(),
        lagCommits: 0,
        baseline: "complete",
      });
      await run.stop();
    });
  });
});

// ─── Event disclosure ────────────────────────────────────────────────────────────────────────────

type Fact = { type: string; payload: Json };
/** A domain whose commands each carry one event, as the server's `coreSource` writes. */
const facts: Domain<Fact, Record<string, never>> = {
  projections: {},
  decide: (command) => [{ type: command.body.type, typeVersion: 1, payload: command.body.payload }],
  accepts: () => true,
};
let serial = 0;
const record = (w: World, type: string, payload: Json) =>
  (w.coordinator as unknown as { handle(c: Command<Fact>): Promise<{ ok: boolean }> }).handle({
    key: `fact-${++serial}`,
    stream: "directory",
    actor: { kind: "user", id: "admin.one" },
    body: { type, payload },
  });

const alice = {
  id: "alice.chen",
  roles: ["maintainer"],
  status: "active",
  identities: [{ kind: "github", login: "alice", id: 1001 }],
};
const bobTailnet = { kind: "tailnet", login: "bob@example.com", id: "42" };
const bob = { id: "bob.osei", roles: ["viewer"], status: "active", identities: [bobTailnet] };

describe("event disclosure", () => {
  it("applies the table to one event, and never changes the stored event", () => {
    const event = (type: string, payload: unknown) =>
      ({ id: "writer:1", type, typeVersion: 1, payload }) as unknown as EventEnvelope;
    const added = event("user.added", { user: bob });
    const initialized = event("directory.initialized", { owner: alice.id, user: alice });
    const bound = event("user.identity_bound", { id: bob.id, identity: bobTailnet });
    const unbound = event("user.identity_unbound", { id: bob.id, identity: bobTailnet });
    const other = event("run.started", { identities: "not a list", note: "as stored" });

    // Whoever may read restricted data gets every event as stored.
    for (const e of [added, initialized, bound, unbound, other])
      expect(discloseEvent(e, DISCLOSURE, true)).toBe(e);
    // Everyone else: identity events omitted, user identities removed, the rest as stored.
    expect(discloseEvent(bound, DISCLOSURE, false)).toBeUndefined();
    expect(discloseEvent(unbound, DISCLOSURE, false)).toBeUndefined();
    expect(discloseEvent(added, DISCLOSURE, false)).toEqual(
      event("user.added", { user: { ...bob, identities: [] } }),
    );
    expect(discloseEvent(initialized, DISCLOSURE, false)).toEqual(
      event("directory.initialized", { owner: alice.id, user: { ...alice, identities: [] } }),
    );
    expect(discloseEvent(other, DISCLOSURE, false)).toBe(other);
    expect((added.payload as { user: typeof bob }).user.identities).toEqual(bob.identities);
    // A type the table doesn't name is sent as stored.
    expect(discloseEvent(added, [], false)).toBe(added);
  });

  it(
    "filters an open stream per event as it is sent, with the viewer's rights after that event; the stream ends when read is lost",
    () =>
      inWorld(
        async (w) => {
          const run = w.replicate();
          const reads = replicaReads({
            node: "laptop",
            log: w.log,
            status: run.status,
            disclosure: DISCLOSURE,
          });
          // The replica's log, tailed: what an SSE connection reads from.
          const closing = new AbortController();
          async function* tail(): AsyncGenerator<EventEnvelope> {
            let sent = 0;
            while (!closing.signal.aborted) {
              const events = await w.replica.history();
              while (sent < events.length) yield events[sent++] as EventEnvelope;
              await new Promise((resolve) => setTimeout(resolve, 3));
            }
          }
          // The viewer's rights as the directory stands after each event: Alice's roles.
          let roles = ["maintainer"];
          const rights = (after: EventEnvelope): ViewerRights => {
            const payload = after.payload as { id?: string; roles?: string[] };
            if (after.type === "user.roles_set" && payload.id === alice.id)
              roles = payload.roles ?? [];
            return { read: roles.length > 0, restricted: roles.includes("maintainer") };
          };
          const sent: EventEnvelope[] = [];
          let open = true;
          const stream = (async () => {
            for await (const event of reads.events(tail(), rights)) sent.push(event);
            open = false;
          })();
          const shown = () =>
            sent.map((e) => [
              e.type,
              (e.payload as { user?: typeof bob }).user?.identities?.length,
            ]);

          // While Alice may read restricted data, her open stream carries events as stored.
          await record(w, "directory.initialized", { owner: alice.id, user: alice });
          await record(w, "user.added", { user: bob });
          await record(w, "user.identity_bound", { id: bob.id, identity: bobTailnet });
          await until(() => sent.length === 3, "the first three events");
          expect(shown()).toEqual([
            ["directory.initialized", 1],
            ["user.added", 1],
            ["user.identity_bound", undefined],
          ]);
          expect(sent).toEqual(await w.replica.history());

          // She is demoted to viewer. From that event on, the same open stream redacts: an
          // identity binding that arrives on it is omitted, and a user arrives without identities.
          await record(w, "user.roles_set", { id: alice.id, roles: ["viewer"] });
          await record(w, "user.identity_bound", {
            id: alice.id,
            identity: { kind: "slack", team: "T0ACME42", user: "U0ALICE" },
          });
          await record(w, "user.added", { user: { ...bob, id: "bob.two" } });
          await record(w, "run.noted", { note: "ordinary events still arrive" });
          await until(() => sent.length === 6, "the events after the demotion");
          expect(shown().slice(3)).toEqual([
            ["user.roles_set", undefined],
            ["user.added", 0],
            ["run.noted", undefined],
          ]);
          // The ids stay the stored ids, so the gap is the omitted event's.
          expect(sent.map((e) => e.id)).toEqual([
            "writer:1",
            "writer:2",
            "writer:3",
            "writer:4",
            "writer:6",
            "writer:7",
          ]);
          // Nothing in the store changed: only what was sent.
          expect((await w.replica.history()).map((e) => e.type)).toContain("user.identity_bound");

          // She loses `read`: the stream is closed, and nothing after that is sent.
          await record(w, "user.roles_set", { id: alice.id, roles: [] });
          await record(w, "run.noted", { note: "after she lost read" });
          await until(() => !open, "the stream to close");
          await stream;
          expect(sent.length).toBe(6);
          closing.abort();
          await run.stop();
        },
        { domain: facts as unknown as Domain<never, never> },
      ),
    TIMEOUT,
  );
});
