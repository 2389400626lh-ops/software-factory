/**
 * `factory up --serve-workers` and `factory worker` across processes (ADR-0014's and ADR-0018's
 * P2-20 conditions), on recorded data: the coordinator and its workers are real processes on one
 * machine, over the coordinator's Unix socket, with the stand-ins in serve-workers/support.ts.
 */
import { execFileSync, spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { join } from "node:path";
import {
  API_ROUTES,
  type NodesResponse,
  type RunDetailResponse,
  TEAM_API_ROUTES,
} from "@agentrail/contracts";
import { send } from "@agentrail/net";
import { deviceKey, httpsTransport, workerClient } from "@agentrail/sync";
import { afterEach, describe, expect, it } from "vitest";
import { nodeCommand, readDeviceProfile } from "../src/node.ts";
import { type ReplicaStarted, replicaServer, startReplica } from "../src/replica.ts";
import { OWNER_SOCKET_HEADERS, postOwner } from "../src/team-client.ts";
import { findFactoryNet } from "../src/up-git-proxy.ts";
import {
  crossProcessHarness,
  DONE,
  eventsOf,
  type Harness,
  type Line,
  TAILNET,
} from "./serve-workers/support.ts";

const sqliteOpen = (
  process.versions.bun
    ? await import("@agentrail/store/sqlite-bun")
    : await import("@agentrail/store/sqlite-node")
).open;

let h: Harness | undefined;
let replicas: ReplicaStarted[] = [];

afterEach(async () => {
  for (const r of replicas) await r.close();
  replicas = [];
  await h?.close();
  h = undefined;
});

async function replicaOf(
  harness: Harness,
  rebuild = false,
  https?: { origin: string; stateDir: string; ca: Buffer },
) {
  const started = await startReplica(
    {
      coordinator: https
        ? { transport: "https", origin: https.origin }
        : { transport: "unix", socketPath: harness.socket },
      stateDir: https?.stateDir ?? join(harness.dir, "replica"),
      ...(https ? {} : { node: "laptop-replica" }),
      rebuild,
      port: 0,
    },
    {
      cwd: harness.dir,
      out: () => {},
      err: () => {},
      stop: new Promise(() => {}),
      sqlite: sqliteOpen,
      // The replica's owner-only server, on the owner socket in its state directory.
      serve: replicaServer({
        serve: process.versions.bun
          ? (await import("@agentrail/server/serve-bun")).serveBun
          : (await import("@agentrail/server/serve-node")).serveNode,
        owner: { kind: "user", id: "tester.owner" },
        port: 0,
      }),
      waitMs: 500,
      backoffMs: { first: 50, most: 500 },
      ...(https ? { ca: https.ca } : {}),
    },
  );
  if (!started.ok) throw new Error(started.message);
  replicas.push(started.started);
  return started.started;
}

const hasOpenssl = spawnSync("openssl", ["version"]).status === 0;
const hasFactoryNet =
  findFactoryNet(process.env) !== undefined || spawnSync("go", ["version"]).status === 0;

/** A self-signed certificate for 127.0.0.1, as P2-23's own test makes one. */
function selfSigned(dir: string) {
  const config = join(dir, "openssl.cnf");
  writeFileSync(
    config,
    "[req]\nprompt=no\ndistinguished_name=dn\nx509_extensions=ext\n[dn]\nCN=localhost\n[ext]\nsubjectAltName=IP:127.0.0.1\nbasicConstraints=critical,CA:TRUE\n",
  );
  execFileSync(
    "openssl",
    ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-config", config, "-days", "1"].concat([
      "-keyout",
      join(dir, "tls.key"),
      "-out",
      join(dir, "tls.crt"),
    ]),
    { stdio: "ignore" },
  );
  return { cert: join(dir, "tls.crt"), key: join(dir, "tls.key") };
}

/** A port free on 127.0.0.1 now. */
const freePort = () =>
  new Promise<number>((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      server.close(() => resolve(typeof address === "object" && address ? address.port : 0));
    });
  });

/** GET on an owner socket: the coordinator's, or (`socket`) a replica's. */
async function ownerGet<T>(harness: Harness, path: string, socket?: string): Promise<T> {
  const r = await send({
    socketPath: socket ?? join(harness.stateDir, "owner.sock"),
    method: "GET",
    path,
    headers: { ...OWNER_SOCKET_HEADERS },
    timeoutMs: 10_000,
  });
  if (!r.ok) throw new Error(r.error.message);
  return JSON.parse(new TextDecoder().decode(r.value.body)) as T;
}

/** A replica's view of a run, folded by its own engine from the commits it ingested. */
async function replicaRun(r: ReplicaStarted, runId: string) {
  const core = r.log.core() as unknown as {
    projections(stream: string): Promise<{ run: { status: string } | null }>;
  };
  return (await core.projections(`run:${runId}`)).run;
}

const finished = (status: string) => status === "succeeded";

/** Polls the run's detail until it has finished. */
const runFinished = (harness: Harness, runId: string) =>
  harness.until(
    () => harness.detail(runId),
    (d: RunDetailResponse) => finished(d.run.status),
    `run ${runId} finished`,
    120_000,
  );

const statuses = (d: RunDetailResponse) =>
  eventsOf(d, "run.status_changed").map((e) => (e.payload as { to: string }).to);
const grantedTo = (d: RunDetailResponse) =>
  eventsOf(d, "lease.granted").map((e) => (e.payload as { worker: string }).worker);
const probeOf = (runId: string, after: number, match: (l: Line) => boolean) => (l: Line) =>
  l.event === "probe" && l.runId === runId && (l.at as number) > after && match(l);

describe("factory up --serve-workers with workers in other processes", () => {
  it("runs a labelled issue's attempt on a worker, with one pull request and one comment", async () => {
    h = await crossProcessHarness();
    await h.coordinator({ ttlMs: 6000, heartbeatMs: 1000 });
    const w = await h.worker("a");
    const issue = h.issue("Add a note");
    const runId = await h.runOf(issue.number);
    const done = await runFinished(h, runId);
    // The attempt ran on the worker, under its lease, with the lease's model token.
    expect(
      eventsOf(done, "lease.granted").map((e) => (e.payload as { worker: string }).worker),
    ).toEqual(["worker-a"]);
    expect(w.lines.find((l) => l.event === "model" && l.runId === runId)).toMatchObject({
      status: 200,
    });
    expect(h.pullsOf(runId)).toHaveLength(1);
    expect(h.doneComments(issue.number)).toHaveLength(1);
  }, 180_000);

  it("a worker killed mid-attempt: the run shows stalled, then finishes on another worker with one pull request", async () => {
    h = await crossProcessHarness();
    await h.coordinator({ ttlMs: 6000, heartbeatMs: 1000 });
    const a = await h.worker("a", "hang");
    const issue = h.issue("Survive a crash");
    const runId = await h.runOf(issue.number);
    await a.waitFor((l) => l.event === "session" && l.runId === runId, "worker a's session");
    const init = await postOwner(join(h.stateDir, "owner.sock"), TEAM_API_ROUTES.users, {
      kind: "initialize",
      id: "tester.owner",
      github: { kind: "github", login: "tester", id: 4242 },
    });
    expect(init).toMatchObject({ ok: true, value: { status: 202 } });
    h.readAsOwner();
    const nodes = await ownerGet<NodesResponse>(h, TEAM_API_ROUTES.nodes);
    const active = nodes.nodes.find((node) => node.id === "worker-a")?.running;
    expect(active).toEqual([
      {
        runId,
        stage: { id: "implement", attempt: 1 },
        leaseExpiresAt: expect.any(String),
      },
    ]);
    expect(Date.parse(active?.[0]?.leaseExpiresAt ?? "")).toBeGreaterThan(Date.now());
    await a.kill();
    await h.worker("b");
    const done = await runFinished(h, runId);
    // Worker a holds the attempt first, is killed, and worker b finishes it. Under load a lease
    // can lapse and be granted again (the dispatcher doing its job), so assert the handoff order
    // and that worker a never holds the attempt again once worker b takes over.
    const granted = grantedTo(done);
    const firstB = granted.indexOf("worker-b");
    expect(granted[0]).toBe("worker-a");
    expect(firstB).toBeGreaterThan(0);
    expect(granted.slice(firstB).every((worker) => worker === "worker-b")).toBe(true);
    expect(eventsOf(done, "lease.expired").length).toBeGreaterThanOrEqual(1);
    expect(statuses(done)).toContain("stalled");
    expect(statuses(done).at(-1)).toBe("succeeded");
    const after = await ownerGet<NodesResponse>(h, TEAM_API_ROUTES.nodes);
    expect(after.nodes.flatMap((node) => node.running ?? [])).toEqual([]);
    expect(h.pullsOf(runId)).toHaveLength(1);
    expect(h.doneComments(issue.number)).toHaveLength(1);
  }, 180_000);

  it("a coordinator restart with an attempt running and a comment in flight: one pull request and one comment each", async () => {
    h = await crossProcessHarness();
    // Keep the lease live through a slow restart on a loaded runner.
    const timing = { ttlMs: 30_000, heartbeatMs: 2000, monotonicScale: 100 };
    let c = await h.coordinator(timing);
    const w = await h.worker("a", "wait");
    // The first run goes through to its comment, which GitHub commits and never answers.
    const held = h.holdComment((body) => body.includes(DONE));
    const one = h.issue("First");
    const first = await h.runOf(one.number);
    await h.release(first);
    // The second run's attempt is running on the worker meanwhile.
    const two = h.issue("Second");
    const second = await h.runOf(two.number);
    await w.waitFor((l) => l.event === "session" && l.runId === second, "the second attempt");
    await held;
    // The coordinator dies with the comment in flight, and comes back within the lease's TTL.
    await c.kill();
    h.dropHeld();
    c = await h.coordinator(timing);
    const back = Date.now();
    // The running attempt's model token works again: its record outlived the coordinator.
    await w.waitFor(
      probeOf(second, back, (l) => l.model === 200),
      "the lease's model token working after the restart",
    );
    await h.release(second);
    const [d1, d2] = [await runFinished(h, first), await runFinished(h, second)];
    // The comment was delivered again after the restart, looked for its marker first, and
    // found the one GitHub had committed.
    expect(h.doneComments(one.number)).toHaveLength(1);
    const commentStarts = eventsOf(d1, "effect.started").filter((e) => {
      const p = e.payload as { effect: string; idempotencyKey: string };
      return p.effect === "github.comment" && !p.idempotencyKey.includes(":issue-status:");
    });
    expect(commentStarts.length).toBeGreaterThanOrEqual(2);
    expect(h.pullsOf(first)).toHaveLength(1);
    // The running attempt kept its lease across the restart: granted once, never expired.
    expect(grantedTo(d2)).toEqual(["worker-a"]);
    expect(eventsOf(d2, "lease.expired")).toHaveLength(0);
    expect(h.pullsOf(second)).toHaveLength(1);
    expect(h.doneComments(two.number)).toHaveLength(1);
  }, 240_000);

  // P2-R2a H4: the model proxy came back on a new port, so a lane opened before the restart was
  // pinned to a dead one; and the git proxy was restarted on a new socket (the old one exiting
  // with its coordinator), so the attempt's session was gone.
  (hasFactoryNet ? it : it.skip)(
    "an attempt's lane and git session outlive a coordinator restart on this machine, with the production git proxy",
    async () => {
      const harness = await crossProcessHarness();
      h = harness;
      const timing = { ttlMs: 30_000, heartbeatMs: 2000, gitProxy: "kept" as const };
      let c = await h.coordinator(timing);
      const init = await postOwner(join(h.stateDir, "owner.sock"), TEAM_API_ROUTES.users, {
        kind: "initialize",
        id: "tester.owner",
        github: { kind: "github", login: "tester", id: 4242 },
      });
      expect(init).toMatchObject({ ok: true, value: { status: 202 } });
      h.readAsOwner();
      const w = await h.worker("a", "wait", { lane: true });
      const issue = h.issue("Keep the lane");
      const runId = await h.runOf(issue.number);
      const session = String(
        (await w.waitFor((l) => l.event === "session" && l.runId === runId, "the session")).id,
      );
      await w.waitFor(
        probeOf(runId, 0, (l) => l.git === true && l.model === 200),
        "the lane's model calls and the session working",
      );
      async function leaseExpiry() {
        const nodes = await ownerGet<NodesResponse>(harness, TEAM_API_ROUTES.nodes);
        const running = nodes.nodes.find((node) => node.id === "worker-a")?.running;
        const lease = running?.find((entry) => entry.runId === runId);
        if (!lease) throw Error("The worker has no live lease for this run");
        return Date.parse(lease.leaseExpiresAt);
      }
      const before = await leaseExpiry();
      await c.kill();
      const killedAt = Date.now();
      c = await h.coordinator(timing);
      const back = Date.now();
      // The lane opened before the restart reaches the restarted proxy, with the lease's token.
      await w.waitFor(
        probeOf(runId, back, (l) => l.git === true && l.model === 200),
        "the same lane and session working after the restart",
      );
      // A renewal racing the pre-kill read could only extend to killedAt + TTL.
      await h.until(
        async () => ({
          expiry: await leaseExpiry(),
          grants: grantedTo(await harness.detail(runId)),
        }),
        ({ expiry, grants }) =>
          expiry > Math.max(before, killedAt + timing.ttlMs) &&
          grants.length === 1 &&
          grants[0] === "worker-a",
        "the original lease renewed after restart",
        30_000,
      );
      // The attempt pushes through the session it opened before the restart, and the restarted
      // coordinator freezes and reads that session to accept the report.
      await h.release(runId);
      const pushed = await w.waitFor((l) => l.event === "pushed" && l.runId === runId, "the push");
      const done = await runFinished(h, runId);
      expect(grantedTo(done)).toEqual(["worker-a"]);
      expect(eventsOf(done, "lease.expired")).toHaveLength(0);
      // One pull request, of the head pushed through that session.
      const pulls = h.pullsOf(runId);
      expect(pulls).toHaveLength(1);
      const head = execFileSync("git", ["rev-parse", `refs/heads/${pulls[0]?.head}`], {
        cwd: h.forge.bare,
      })
        .toString()
        .trim();
      expect(head).toBe(pushed.head);
      expect(session).toMatch(/^gs:/);
    },
    240_000,
  );

  // P2-R2a H3: on the tailnet, factory-net outlives the coordinator. A restarted coordinator was
  // refused its own data plane and sync port (409), and an orderly stop removed the grants a
  // running lease needed.
  for (const how of ["killed", "stopped"] as const)
    (hasFactoryNet ? it : it.skip)(
      `a coordinator ${how} on the tailnet reclaims its data plane and listener, and the running lease keeps its access`,
      async () => {
        h = await crossProcessHarness({ shortPaths: true });
        if (!(await h.tailnet())) throw new Error("no factory-net");
        // Keep the lease live through a slow restart on a loaded runner.
        const timing = { ttlMs: 30_000, heartbeatMs: 2000, tailnet: true };
        let c = await h.coordinator(timing);
        const w = await h.worker("a", "wait", { tailnet: true });
        const issue = h.issue(`Restart ${how}`);
        const runId = await h.runOf(issue.number);
        // The lease's git session and model token, through the relay and the data plane.
        await w.waitFor(
          probeOf(runId, 0, (l) => l.git === true && l.model === 200),
          "the lease's access through the data plane",
        );
        const before = await h.tailnetListeners();
        expect(Object.keys(before).sort()).toEqual([
          String(TAILNET.syncPort),
          String(TAILNET.dataPlanePort),
        ]);
        if (how === "killed") await c.kill();
        else await c.stop();
        c = await h.coordinator(timing);
        const back = Date.now();
        // The data plane is the one factory-net kept (its listener, its grants); a killed
        // coordinator's sync port is taken over on its listener too.
        const after = await h.tailnetListeners();
        expect(after[TAILNET.dataPlanePort]).toBe(before[TAILNET.dataPlanePort]);
        if (how === "killed") expect(after[TAILNET.syncPort]).toBe(before[TAILNET.syncPort]);
        else expect(after[TAILNET.syncPort]).toBeDefined();
        // The original lease renews, and its original model token and git session still work.
        await w.waitFor(
          probeOf(runId, back, (l) => l.git === true && l.model === 200),
          "the same lease's access after the restart",
        );
        await h.release(runId);
        const done = await runFinished(h, runId);
        expect(grantedTo(done)).toEqual(["worker-a"]);
        expect(eventsOf(done, "lease.expired")).toHaveLength(0);
        expect(h.pullsOf(runId)).toHaveLength(1);
      },
      240_000,
    );

  (hasFactoryNet ? it : it.skip)(
    "a refused coordinator on another store leaves the first worker's model route serving",
    async () => {
      h = await crossProcessHarness({ shortPaths: true });
      if (!(await h.tailnet())) throw new Error("no factory-net");
      const second = {
        stateDir: join(h.dir, "second"),
        modelUpstream: (await h.startModelProvider()).url,
      };
      const timing = { ttlMs: 60_000, heartbeatMs: 1000, tailnet: true };
      await h.coordinator(timing);
      const w = await h.worker("a", "wait", { tailnet: true });
      const runId = await h.runOf(h.issue("Keep the original model route").number);
      await w.waitFor(
        probeOf(runId, 0, (l) => l.model === 200),
        "original model access",
      );
      const calls = h.model.calls.length;
      await expect(
        h.coordinator({
          ...timing,
          ...second,
        }),
      ).rejects.toThrow(/refused to expose the sync listener/);
      const refusedAt = Date.now();
      const after = await w.waitFor(
        probeOf(runId, refusedAt, () => true),
        "model call after refusal",
      );
      expect(after.model).toBe(200);
      expect(h.model.calls.slice(calls)).toContain("POST /v1/messages");

      // Even with a free sync port, another store on the same installation cannot move the plane.
      await expect(
        h.coordinator({
          ...timing,
          ...second,
          extra: { syncPort: TAILNET.syncPort + 2 },
        }),
      ).rejects.toThrow(/refused to start the data plane/);
      expect(await h.tailnetListeners()).not.toHaveProperty(String(TAILNET.syncPort + 2));
    },
    240_000,
  );

  (hasFactoryNet ? it : it.skip)(
    "factory-net restarted with the coordinator on the tailnet: the renewing worker hears its access is gone, and the attempt runs again at once",
    async () => {
      h = await crossProcessHarness({ shortPaths: true });
      if (!(await h.tailnet())) throw new Error("no factory-net");
      // A TTL far longer than the test: the attempt can only come back by being handed back.
      const timing = { ttlMs: 60_000, heartbeatMs: 1000, tailnet: true };
      let c = await h.coordinator(timing);
      const w = await h.worker("a", "wait", { tailnet: true });
      const issue = h.issue("Lose the data plane");
      const runId = await h.runOf(issue.number);
      await w.waitFor(
        probeOf(runId, 0, (l) => l.git === true && l.model === 200),
        "the lease's access through the data plane",
      );
      await c.kill();
      await h.restartTailnetNode();
      c = await h.coordinator(timing);
      // The lease's grant and session went with factory-net, and nothing can put them back: its
      // renewal hands it back, and the worker is offered the attempt again with new access.
      const again = await h.until(
        () => h?.detail(runId) as Promise<RunDetailResponse>,
        (d) => grantedTo(d).length === 2,
        "the attempt granted again",
        30_000,
      );
      expect(eventsOf(again, "lease.released")).toHaveLength(1);
      expect(eventsOf(again, "lease.expired")).toHaveLength(0);
      await h.release(runId);
      const done = await runFinished(h, runId);
      expect(grantedTo(done)).toEqual(["worker-a", "worker-a"]);
      expect(h.pullsOf(runId)).toHaveLength(1);
    },
    240_000,
  );

  (hasFactoryNet ? it : it.skip)(
    "a coordinator down longer than a lease on the tailnet: the data-plane grant lapses on factory-net's clock, and the attempt runs again",
    async () => {
      h = await crossProcessHarness({ shortPaths: true });
      if (!(await h.tailnet())) throw new Error("no factory-net");
      const timing = { ttlMs: 3000, heartbeatMs: 1000, tailnet: true };
      const c = await h.coordinator(timing);
      const a = await h.worker("a", "hang", { tailnet: true });
      const issue = h.issue("Outlast the coordinator on the tailnet");
      const runId = await h.runOf(issue.number);
      await a.waitFor(
        probeOf(runId, 0, (l) => l.git === true && l.model === 200),
        "the lease's access through the data plane",
      );
      const killed = Date.now();
      await c.kill();
      // No coordinator renews it: the grant lapses at the lease's expiry, on factory-net's clock.
      const lapsed = await a.waitFor(
        probeOf(runId, killed, (l) => l.git === false && l.model !== 200),
        "the data-plane grant lapsed",
        30_000,
      );
      expect((lapsed.at as number) - killed).toBeLessThan(2 * timing.ttlMs + 3000);
      // Back again: the sweep records the stall, and the attempt runs again.
      await a.kill();
      await h.coordinator(timing);
      await h.worker("b", "push", { tailnet: true });
      const done = await runFinished(h, runId);
      expect(statuses(done)).toContain("stalled");
      expect(eventsOf(done, "lease.expired")).toHaveLength(1);
      // The fake tailnet has one worker identity: both attempts were worker-a's.
      expect(grantedTo(done)).toEqual(["worker-a", "worker-a"]);
      expect(h.pullsOf(runId)).toHaveLength(1);
    },
    240_000,
  );

  it("a coordinator down longer than a lease: the worker's git session lapses on the git proxy's clock alone", async () => {
    h = await crossProcessHarness();
    // Six seconds, as the other cross-process tests: with three, a loaded machine delayed a
    // heartbeat past the lease before the coordinator was even killed.
    const timing = { ttlMs: 6000, heartbeatMs: 1000 };
    const c = await h.coordinator(timing);
    const a = await h.worker("a", "hang");
    const issue = h.issue("Outlast the coordinator");
    const runId = await h.runOf(issue.number);
    await a.waitFor(
      probeOf(runId, 0, (l) => l.git === true && l.model === 200),
      "the lease's session and token working",
    );
    const session = String(
      (await a.waitFor((l) => l.event === "session" && l.runId === runId, "the session")).id,
    );
    const killed = Date.now();
    await c.kill();
    // The model proxy runs in the coordinator's process: it serves nothing once that stops.
    await a.waitFor(
      probeOf(runId, killed, (l) => l.model !== 200),
      "the model token refused",
    );
    // The git session works until its own expiry (the lease's, plus one TTL), then lapses on
    // the git proxy's clock, with no coordinator to revoke it.
    await a.waitFor(
      probeOf(runId, killed, (l) => l.git === true),
      "the session still working",
    );
    const lapsed = await a.waitFor(
      probeOf(runId, killed, (l) => l.git === false),
      "the session lapsed",
      60_000,
    );
    expect((lapsed.at as number) - killed).toBeLessThan(2 * timing.ttlMs + 3000);
    expect(h.proxy.sessions.get(session)).toMatchObject({ lapsed: true, closed: false });
    // Back again: the sweep records the stall, and the attempt runs again elsewhere.
    await a.kill();
    await h.coordinator(timing);
    await h.worker("b");
    const done = await runFinished(h, runId);
    expect(statuses(done)).toContain("stalled");
    // Worker a holds the attempt first and worker b finishes it. Under load a lease can lapse and
    // be granted again before the coordinator is killed (the dispatcher doing its job), so the
    // test asserts the order and the outcome, as the laptop-worker test below does.
    const granted = grantedTo(done);
    expect(granted[0]).toBe("worker-a");
    expect(granted.at(-1)).toBe("worker-b");
    expect(h.pullsOf(runId)).toHaveLength(1);
  }, 180_000);

  it("a laptop worker offline past its deadline stops, and its late report is refused and recorded as a conflict", async () => {
    h = await crossProcessHarness();
    // Six seconds, as the other cross-process tests: a loaded runner can delay a healthy worker's
    // heartbeats past a shorter lease, which then lapses and is granted again (correctly).
    await h.coordinator({ ttlMs: 6000, heartbeatMs: 1000 });
    const a = await h.worker("a", "wait");
    const issue = h.issue("Sleep through it");
    const runId = await h.runOf(issue.number);
    await a.waitFor((l) => l.event === "session" && l.runId === runId, "worker a's session");
    // The laptop goes to sleep holding the lease; another worker is granted the attempt.
    a.child.kill("SIGSTOP");
    const b = await h.worker("b", "wait");
    await b.waitFor((l) => l.event === "session" && l.runId === runId, "worker b's session");
    // Back online: past its own deadline, it stops at once and reports what it has, which the
    // coordinator refuses and records as the attempt having run twice.
    a.child.kill("SIGCONT");
    const conflicted = await h.until(
      () => h?.detail(runId) as Promise<RunDetailResponse>,
      (d) => eventsOf(d, "lease.conflict_detected").length > 0,
      "the conflict recorded",
    );
    expect(eventsOf(conflicted, "lease.conflict_detected").length).toBeGreaterThanOrEqual(1);
    await h.release(runId);
    const done = await runFinished(h, runId);
    // Worker a holds the attempt first and worker b finishes it. Under load a lease can lapse and
    // be granted again on top of that, which is the dispatcher doing its job, so the test asserts
    // the order and the outcome, not the exact count of grants.
    const granted = grantedTo(done);
    expect(granted[0]).toBe("worker-a");
    expect(granted.at(-1)).toBe("worker-b");
    expect(granted.indexOf("worker-b")).toBeGreaterThan(0);
    expect(eventsOf(done, "lease.conflict_detected").length).toBeGreaterThanOrEqual(1);
    expect(h.pullsOf(runId)).toHaveLength(1);
  }, 180_000);

  it("a replica copies the coordinator's log commit by commit, follows it live, and --rebuild starts it over", async () => {
    h = await crossProcessHarness();
    await h.coordinator({ ttlMs: 6000, heartbeatMs: 1000 });
    await h.worker("a");
    const one = h.issue("Copied later");
    const first = await h.runOf(one.number);
    await runFinished(h, first);
    // A new replica copies the history, binding the coordinator it found there.
    const r = await replicaOf(h);
    await h.until(
      async () => r.replicator.status(),
      (s) => s.state === "tailing",
      "the replica tailing",
    );
    expect((await replicaRun(r, first))?.status).toBe("succeeded");
    // Its owner reads it on the replica's own owner socket, offline or not.
    const replicaSocket = join(h.dir, "replica", "owner.sock");
    expect(await ownerGet(h, API_ROUTES.health, replicaSocket)).toMatchObject({
      node: { role: "replica" },
    });
    const served = await h.until(
      () =>
        ownerGet<{ id: string; status: string }[]>(h as Harness, API_ROUTES.runs, replicaSocket),
      (runs) => runs.some((run) => run.id === first && run.status === "succeeded"),
      "the replica serving the run",
    );
    expect(served.map((run) => run.id)).toContain(first);
    const authority = await r.log.authority();
    expect(authority).toMatchObject({
      state: "replica",
      following: { key: "machine:test-coordinator", writer: "workflow" },
    });
    // A later run arrives commit by commit while it tails.
    const two = h.issue("Copied live");
    const second = await h.runOf(two.number);
    await runFinished(h, second);
    await h.until(
      () => replicaRun(r, second),
      (run) => run?.status === "succeeded",
      "the replica holding the second run",
    );
    // `--rebuild` exports the old copy, then copies the coordinator's log from the start.
    await r.close();
    replicas = [];
    const again = await replicaOf(h, true);
    expect(again.rebuilt?.exported).toBeGreaterThan(0);
    await h.until(
      () => replicaRun(again, second),
      (run) => run?.status === "succeeded",
      "the rebuilt replica holding the runs",
    );
  }, 180_000);

  it("factory team init on the owner socket starts the directory in the run engine, and it replicates", async () => {
    h = await crossProcessHarness();
    await h.coordinator({ ttlMs: 6000, heartbeatMs: 1000 });
    await h.worker("a");
    const r = await replicaOf(h);
    const init = await postOwner(join(h.stateDir, "owner.sock"), TEAM_API_ROUTES.users, {
      kind: "initialize",
      id: "tester.owner",
      github: { kind: "github", login: "tester", id: 4242 },
    });
    expect(init).toMatchObject({ ok: true, value: { status: 202 } });
    h.readAsOwner();
    // The owner socket is the directory's admin now.
    expect(await ownerGet(h, API_ROUTES.me)).toMatchObject({
      id: "tester.owner",
      via: "owner_socket",
    });
    // The node list shows the worker and the replica, as the coordinator heard from them.
    const nodes = await ownerGet<NodesResponse>(h, TEAM_API_ROUTES.nodes);
    const listed = (nodes as { nodes?: { id: string; roles: string[] }[] }).nodes ?? nodes;
    expect(listed).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: "worker-a", roles: ["worker"] }),
        expect.objectContaining({ id: "laptop-replica", roles: ["worker", "replica"] }),
      ]),
    );
    // The replica copies the directory too: its engine runs the same domains.
    await h.until(
      async () =>
        (
          (await (
            r.log.core() as unknown as {
              projections(s: string): Promise<{ directory: { owner: string } | null }>;
            }
          ).projections("directory")) as { directory: { owner: string } | null }
        ).directory,
      (d) => d?.owner === "tester.owner",
      "the replica holding the directory",
    );
    // Runs still go through: the run decider reads the directory in its transaction now.
    const issue = h.issue("After the team");
    const runId = await h.runOf(issue.number);
    await runFinished(h, runId);
    expect(h.pullsOf(runId)).toHaveLength(1);
  }, 180_000);

  (hasOpenssl ? it : it.skip)(
    "over HTTPS with device keys, with no tailnet: a replica follows the coordinator, and worker tokens and routes are refused",
    async () => {
      h = await crossProcessHarness();
      const tls = selfSigned(h.dir);
      const port = await freePort();
      await h.coordinator({
        ttlMs: 6000,
        heartbeatMs: 1000,
        extra: { httpsPort: port, tlsCert: tls.cert, tlsKey: tls.key },
      });
      const init = await postOwner(join(h.stateDir, "owner.sock"), TEAM_API_ROUTES.users, {
        kind: "initialize",
        id: "tester.owner",
        github: { kind: "github", login: "tester", id: 4242 },
      });
      expect(init).toMatchObject({ ok: true, value: { status: 202 } });
      h.readAsOwner();
      const origin = `https://127.0.0.1:${port}`;
      const ca = readFileSync(tls.cert);
      // An attempt is ready, and no worker is on the Unix socket yet.
      const issue = h.issue("Over HTTPS");
      const runId = await h.runOf(issue.number);
      const workerToken = await postOwner(join(h.stateDir, "node-admin.sock"), "/nodes/token", {
        role: "worker",
        pools: ["workers"],
      });
      expect(workerToken).toMatchObject({ ok: true, value: { status: 403 } });
      if (!workerToken.ok) throw new Error(workerToken.error.message);
      expect(JSON.stringify(workerToken.value.body)).toContain("HTTPS serves replicas only");
      // Even an enrolled device cannot use the worker routes on the HTTPS listener.
      const token = await nodeCommand(
        { kind: "token", role: "replica", pools: [], stateDir: h.stateDir },
        { cwd: h.dir },
      );
      expect(token).toMatchObject({ code: 0 });
      const laptopWorker = join(h.dir, "laptop-worker");
      // Its own node id: the replica below joins from this host too, under the host's name.
      await mkdir(laptopWorker, { recursive: true, mode: 0o700 });
      await writeFile(
        join(laptopWorker, "device-origin.json"),
        JSON.stringify({ node: "laptop-worker", origin }),
        { mode: 0o600 },
      );
      expect(
        await nodeCommand(
          { kind: "join", origin, token: token.stdout.trim(), stateDir: laptopWorker },
          { cwd: h.dir, ca },
        ),
      ).toMatchObject({ code: 0 });
      const device = await readDeviceProfile(laptopWorker);
      const overHttps = workerClient({
        transport: httpsTransport({ node: device.node, key: await deviceKey(laptopWorker), ca }),
        coordinator: { transport: "https", origin },
      });
      const refused = {
        ok: false,
        error: { code: "not_allowed", message: expect.stringContaining("HTTPS listener") },
      };
      expect(
        await overHttps.hello(device.node, {
          protocol: 1,
          version: "test",
          pools: ["workers"],
          providers: ["local"],
          harnesses: ["claude-code"],
          capacity: { agents: 1 },
        }),
      ).toMatchObject(refused);
      expect(
        await overHttps.claim(
          device.node,
          { claimId: "https-claim-1", free: 1, pools: ["workers"], waitMs: 1000 },
          AbortSignal.timeout(15_000),
        ),
      ).toMatchObject(refused);
      // The lease table is as it was: nothing granted, the attempt still waiting.
      expect(grantedTo(await h.detail(runId))).toEqual([]);
      await h.worker("a");
      const done = await runFinished(h, runId);
      expect(grantedTo(done)).toEqual(["worker-a"]);
      const r = await replicaOf(h, false, { origin, stateDir: laptopWorker, ca });
      await h.until(
        () => replicaRun(r, runId),
        (run) => run?.status === "succeeded",
        "the HTTPS replica holding the run",
      );
    },
    180_000,
  );
});
