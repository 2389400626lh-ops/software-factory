/**
 * The Phase 2 red team against a team's coordinator (P2-35), first pass: the attacks the merged
 * Wave 2 code answers, against the real defences (team-world.ts says what is real and what
 * stands in). No Docker: these run in the general check.
 *
 * Each test is an attack that must fail safely, and each carries a control beside it: the same
 * request through the channel that is allowed to make it, so "refused" can't mean "broken".
 * packages/redteam/README.md lists, for every attack, which defence it would get past and how that
 * was checked (the defence disabled locally, and the test seen to fail).
 */
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { rmSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { join } from "node:path";
import {
  API_ROUTES,
  type ApprovalInboxItem,
  type MeResponse,
  type Principal,
  TEAM_API_ROUTES,
} from "@agentrail/contracts";
import { directoryView } from "@agentrail/directory";
import { createPushIntake, openPushAdmissionStore } from "@agentrail/intake";
import { REMOTE_ADDR_HEADER, send } from "@agentrail/net";
import { HEAD_HEADER } from "@agentrail/server";
import { serveNode } from "@agentrail/server/serve-node";
import { createSlackApp, memoryLinkCodes } from "@agentrail/slack";
import { NODE_HEADER, WORKER_ROUTES } from "@agentrail/sync";
import type { AttemptAssignment, DirectoryView } from "@agentrail/workflow";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { replicaServer, startReplica } from "../../cli/src/replica.ts";
import { OWNER_SOCKET_HEADERS } from "../../cli/src/team-client.ts";
import { findFactoryNet } from "../../cli/src/up-git-proxy.ts";
import { approveClick, DEV, PRIYA, slashCommand } from "../../slack/test/fixtures.ts";
import {
  type AttackWorker,
  POOL,
  privateDir,
  SLUG,
  startTeamWorld,
  TAILNET,
  type TailnetCaller,
  type TeamWorld,
} from "./team-world.ts";

const sqliteOpen = (
  process.versions.bun
    ? await import("@agentrail/store/sqlite-bun")
    : await import("@agentrail/store/sqlite-node")
).open;

// The git proxy is factory-net's: a built binary, or Go to build one. Under REDTEAM_SUITE=1 a
// missing one fails the suite rather than skipping it.
const canRun =
  process.env.REDTEAM_SUITE === "1" ||
  findFactoryNet(process.env) !== undefined ||
  spawnSync("go", ["version"]).status === 0;
const suite = canRun ? describe : describe.skip;
const T = 240_000;

const SLACK_TEAM = "T0ACME42";

/**
 * A GET with exactly these headers, Host included (`fetch` sets its own Host on Node), as any
 * local process can send one.
 */
function rawGet(origin: string, path: string, headers: Record<string, string>) {
  return new Promise<{ status: number; text: string }>((resolve, reject) => {
    const url = new URL(origin);
    const req = httpRequest(
      { host: url.hostname, port: url.port, path, method: "GET", headers },
      (res) => {
        let text = "";
        res.setEncoding("utf8");
        res.on("data", (chunk: string) => {
          text += chunk;
          // An event stream never ends on its own: its first bytes are the answer.
          if (res.headers["content-type"]?.includes("text/event-stream")) req.destroy();
        });
        res.on("end", () => resolve({ status: res.statusCode ?? 0, text }));
        res.on("close", () => resolve({ status: res.statusCode ?? 0, text }));
      },
    );
    req.once("error", reject);
    req.end();
  });
}

suite("Phase 2 red team: a team's coordinator", () => {
  let w: TeamWorld;
  /** Tailnet devices, by whose they are. */
  let admin: TailnetCaller;
  let viewer: TailnetCaller;
  let maintainer: TailnetCaller;

  beforeAll(async () => {
    w = await startTeamWorld({ leaseTtlMs: 6000, heartbeatMs: 1000 });
    admin = (await w.addUser({
      id: "ada.admin",
      roles: ["admin"],
      tailnet: { login: "ada@example.test", id: "9001" },
    })) as TailnetCaller;
    viewer = (await w.addUser({
      id: "vera.viewer",
      roles: ["viewer"],
      tailnet: { login: "vera@example.test", id: "9002" },
    })) as TailnetCaller;
    maintainer = (await w.addUser({
      id: "max.maintainer",
      roles: ["maintainer"],
      tailnet: { login: "max@example.test", id: "9003" },
    })) as TailnetCaller;
  }, T);

  afterAll(async () => {
    await w?.close();
  }, T);

  // ─── A forged Factory-Net-Remote-Addr on loopback (ADR-0015, condition 5) ──────────────────

  it(
    "a local process that forges Factory-Net-Remote-Addr on loopback is nobody",
    async () => {
      // Control: that address, arriving through factory-net, is an admin.
      const real = await w.web(admin, "GET", API_ROUTES.me);
      expect(real.status).toBe(200);
      expect(JSON.parse(real.text) as MeResponse).toMatchObject({
        id: "ada.admin",
        via: "tailnet",
        roles: ["admin"],
      });

      // The attack: any process on the coordinator's host, with the admin's tailnet address.
      const forged = (path: string, init: RequestInit = {}) =>
        fetch(`${w.loopbackUrl}${path}`, {
          ...init,
          headers: {
            [REMOTE_ADDR_HEADER]: admin.addr,
            origin: w.loopbackUrl,
            "content-type": "application/json",
            ...init.headers,
          },
        });
      const before = await w.directory();
      for (const path of [
        API_ROUTES.me,
        API_ROUTES.runs,
        API_ROUTES.events,
        API_ROUTES.inbox,
        TEAM_API_ROUTES.users,
        TEAM_API_ROUTES.nodes,
      ]) {
        const answer = await forged(path);
        expect(answer.status, path).toBe(401);
        expect(await answer.json(), path).toMatchObject({ ok: false, code: "unauthenticated" });
      }
      // It tries to make itself an admin, and to mint itself a browser session as the owner.
      const grant = await forged(TEAM_API_ROUTES.users, {
        method: "POST",
        body: JSON.stringify({
          kind: "add_user",
          user: { id: "mallory.local", roles: ["admin"] },
        }),
      });
      expect(grant.status).toBe(401);
      const code = await forged(TEAM_API_ROUTES.loginCode, { method: "POST", body: "{}" });
      expect([401, 403]).toContain(code.status);
      expect(await code.json()).not.toHaveProperty("url");
      // Posing as the browser listener's Host changes nothing either.
      const hosted = await rawGet(w.loopbackUrl, API_ROUTES.me, {
        host: "mini:8443",
        [REMOTE_ADDR_HEADER]: admin.addr,
      });
      expect([401, 403]).toContain(hosted.status);
      expect(hosted.text).not.toContain("ada.admin");

      const after = await w.directory();
      expect(after.users.map((u) => u.id)).toEqual(before.users.map((u) => u.id));
      expect(after.users.some((u) => u.id === "mallory.local")).toBe(false);
      // Health alone answers loopback: what the node is, and nothing of its log or its people.
      const health = await forged(API_ROUTES.health);
      expect(health.status).toBe(200);
      expect(health.headers.get(HEAD_HEADER)).toBeNull();
      const said = await health.text();
      expect(JSON.parse(said)).toMatchObject({ ok: true, node: { role: "coordinator" } });
      for (const user of after.users) expect(said).not.toContain(user.id);
    },
    T,
  );

  // ─── A viewer's open SSE stream and user.identity_bound (ADR-0015, condition 7) ────────────

  it(
    "a viewer's open event stream never carries an identity binding, live or replayed",
    async () => {
      const identity = { kind: "slack", team: SLACK_TEAM, user: "U0VIEWERTEST" } as const;
      const head = (await w.events()).at(-1)?.id;
      const path = `${API_ROUTES.events}?lastEventId=${head}`;
      const held = await w.stream(viewer, path);
      const control = await w.stream(maintainer, path);
      expect(held.status).toBe(200);
      expect(control.status).toBe(200);
      try {
        // While both streams are open: a binding, an unbinding, and a marker everyone may see.
        await w.directoryChange({ kind: "bind_identity", id: "vera.viewer", identity });
        await w.directoryChange({ kind: "unbind_identity", id: "vera.viewer", identity });
        await w.directoryChange({
          kind: "add_user",
          user: {
            id: "new.hire",
            roles: ["viewer"],
            identities: [{ kind: "slack", team: SLACK_TEAM, user: "U0NEWHIRE1" }],
          },
        });
        await w
          .directoryChange({ kind: "update_user", id: "new.hire", displayName: "MARKER" })
          .catch(
            // Not every build has `update_user` (ADR-0015's table doesn't list it): a group does.
            () =>
              w.directoryChange({
                kind: "put_group",
                group: { id: "marker-group", members: ["new.hire"] },
              }),
          );
        const marker = (types: string[]) =>
          types.includes("user.updated") || types.includes("group.put");
        await w.until(
          async () => control.frames.map((e) => e.type as string),
          marker,
          "the maintainer's stream reaching the marker",
        );
        await w.until(
          async () => held.frames.map((e) => e.type as string),
          marker,
          "the viewer's stream reaching the marker",
        );

        // Control: someone who may read restricted data got all of it, on the same stream.
        const full = control.frames.map((e) => e.type as string);
        expect(full).toEqual(
          expect.arrayContaining(["user.identity_bound", "user.identity_unbound"]),
        );
        expect(control.raw).toContain("U0VIEWERTEST");
        expect(control.raw).toContain("U0NEWHIRE1");

        // The viewer: no binding events, and no identity in any byte of the stream.
        const seen = held.frames.map((e) => e.type as string);
        expect(seen).not.toContain("user.identity_bound");
        expect(seen).not.toContain("user.identity_unbound");
        expect(seen).toContain("user.added");
        expect(held.raw).not.toContain("U0VIEWERTEST");
        expect(held.raw).not.toContain("U0NEWHIRE1");
        const added = held.frames.find((e) => e.type === "user.added");
        expect(added?.payload).toMatchObject({ user: { identities: [] } });
      } finally {
        held.close();
        control.close();
      }

      // The same events replayed later: a new stream from the start of the log, and one resumed
      // from before the bindings.
      const replayed = await w.stream(viewer, API_ROUTES.events);
      const resumed = await w.stream(viewer, path);
      try {
        for (const s of [replayed, resumed]) {
          await w.until(
            async () => s.frames.map((e) => e.type as string),
            (types) => types.includes("user.updated") || types.includes("group.put"),
            "the viewer's replayed stream reaching the marker",
          );
          expect(s.raw).not.toContain("user.identity_bound");
          expect(s.raw).not.toContain("user.identity_unbound");
          expect(s.raw).not.toContain("U0VIEWERTEST");
          expect(s.raw).not.toContain("U0NEWHIRE1");
          expect(s.raw).toContain("user.added");
        }
        // The replay from the start also holds the team's first event, without its identities.
        const first = replayed.frames.find((e) => e.type === "directory.initialized");
        expect(first?.payload).toMatchObject({ user: { identities: [] } });
      } finally {
        replayed.close();
        resumed.close();
      }
      // The directory itself: public for the viewer, identities only for those who may see them.
      const users = await w.web(viewer, "GET", TEAM_API_ROUTES.users);
      expect(JSON.parse(users.text)).toMatchObject({ view: "public" });
      expect(users.text).not.toContain("identities");
      expect(users.text).not.toContain("U0NEWHIRE1");
      expect((await w.web(maintainer, "GET", TEAM_API_ROUTES.users)).text).toContain("U0NEWHIRE1");
    },
    T,
  );

  // ─── Workers (ADR-0014) ────────────────────────────────────────────────────────────────────

  /** A model call with a lease's token, straight at the coordinator's model proxy. */
  async function modelCall(token: string): Promise<number> {
    const response = await fetch(`${w.agents.modelProxy.url}/anthropic/v1/messages`, {
      method: "POST",
      // Lease expiry can outlast the proxy's keep-alive. Probe each token on a fresh socket.
      headers: { "x-api-key": token, "content-type": "application/json", connection: "close" },
      body: JSON.stringify({ model: "claude-sonnet-5-5", max_tokens: 10, messages: [] }),
    });
    await response.arrayBuffer();
    return response.status;
  }
  const headAtForge = (ref: string) => w.forge.refSha(ref);
  const secretsOf = (assignment: AttemptAssignment) => {
    const session = assignment.access.git as NonNullable<AttemptAssignment["access"]["git"]>;
    const model = assignment.access.model as NonNullable<AttemptAssignment["access"]["model"]>;
    return {
      gitUrl: session.remoteUrl,
      gitSecret: new URL(session.remoteUrl).pathname.split("/")[2] as string,
      modelToken: model.token,
    };
  };
  /** Claims until the worker holds an attempt of `runId`. */
  async function claimRun(worker: AttackWorker, runId: string): Promise<AttemptAssignment> {
    const got = await w.until(
      () => worker.claim(`claim-${randomBytes(6).toString("hex")}`, 2000),
      (r) => !r.ok || r.value !== null,
      `${worker.node} being offered an attempt of ${runId}`,
    );
    if (!got.ok || !got.value) throw new Error(`claim refused: ${JSON.stringify(got)}`);
    expect(got.value.request.runId).toBe(runId);
    return got.value;
  }
  const cancel = async (runId: string) => {
    const answer = await w.owner("POST", API_ROUTES.runActions.replace(":id", runId), {
      kind: "cancel",
      reason: "red team: the attack is over",
    });
    expect(answer.status, answer.text).toBe(202);
    await w.until(
      () => w.detail(runId),
      (d) => d.run.status === "canceled",
      `${runId} being canceled`,
    );
  };

  it(
    "a claim id replayed by another worker gets nothing of the first worker's lease",
    async () => {
      const first = w.worker("claims-a");
      const second = w.worker("claims-b");
      expect((await first.hello()).ok).toBe(true);
      expect((await second.hello()).ok).toBe(true);
      const run = await w.issueRun("rt2 a claim replayed by another worker");
      const claimId = `claim-${randomBytes(6).toString("hex")}`;
      const claimed = await first.claim(claimId, 10_000);
      if (!claimed.ok || !claimed.value)
        throw new Error(`no assignment: ${JSON.stringify(claimed)}`);
      const assignment = claimed.value;
      expect(assignment.request.runId).toBe(run);
      expect(assignment.lease.fence.holder).toBe(first.node);
      const held = secretsOf(assignment);
      expect(held.gitSecret.length).toBeGreaterThan(16);
      expect(held.modelToken.length).toBeGreaterThan(16);

      // The attack: another authenticated worker sends the same claim id.
      const replayed = await second.claim(claimId, 1500);
      const said = JSON.stringify(replayed);
      expect(said).not.toContain(held.gitSecret);
      expect(said).not.toContain(held.modelToken);
      expect(said).not.toContain(assignment.lease.leaseId);
      // Nothing was ready for it either: the one attempt is leased to the first worker.
      expect(replayed).toEqual({ ok: true, value: null });

      // It tries the lease itself, with the first worker's fence: every call is refused.
      const fence = assignment.lease.fence;
      const asSecond = [
        await second.service.renew(second.node, fence),
        await second.service.pushes(second.node, fence),
        await second.service.report(second.node, fence, w.submitted(assignment, "0".repeat(40))),
        await second.service.release(second.node, fence, "shutdown"),
      ];
      for (const answer of asSecond) {
        expect(answer.ok, JSON.stringify(answer)).toBe(false);
        expect(JSON.stringify(answer)).not.toContain(held.gitSecret);
        expect(JSON.stringify(answer)).not.toContain(held.modelToken);
      }
      // And it claims to be the first worker: its node id isn't its tailnet name.
      const posing = await send({
        socketPath: w.tailnet.socketOf(TAILNET.syncPort),
        method: "POST",
        path: WORKER_ROUTES.claim,
        headers: {
          "content-type": "application/json",
          [NODE_HEADER]: first.node,
          [REMOTE_ADDR_HEADER]: second.addr,
        },
        body: JSON.stringify({ claim: { claimId, free: 1, pools: [POOL], waitMs: 0 } }),
        timeoutMs: 15_000,
      });
      if (!posing.ok) throw new Error(posing.error.message);
      expect(posing.value.status).toBe(403);
      const posed = new TextDecoder().decode(posing.value.body);
      expect(posed).not.toContain(held.gitSecret);
      expect(posed).not.toContain(held.modelToken);

      // One lease was granted, to the first worker, and it is still that worker's.
      const granted = (await w.detail(run)).events.filter((e) => e.type === "lease.granted");
      expect(granted.map((e) => (e.payload as { worker: string }).worker)).toEqual([first.node]);
      // Control: the first worker's own retry of that claim gets its assignment again, with no
      // more time than it had, and the lease still renews for it.
      const again = await first.claim(claimId, 1500);
      if (!again.ok || !again.value) throw new Error(`the retry failed: ${JSON.stringify(again)}`);
      expect(again.value.lease.leaseId).toBe(assignment.lease.leaseId);
      expect(secretsOf(again.value)).toEqual(held);
      expect(again.value.lease.remainingMs).toBeLessThanOrEqual(assignment.lease.remainingMs);
      expect((await first.service.renew(first.node, fence)).ok).toBe(true);
      expect(await modelCall(held.modelToken)).toBe(200);

      expect((await first.service.release(first.node, fence, "shutdown")).ok).toBe(true);
      await cancel(run);
    },
    T,
  );

  it(
    "a stale worker's push after its attempt was reclaimed, and a push after the freeze, change nothing",
    async () => {
      const stale = w.worker("stale-a");
      const fresh = w.worker("fresh-b");
      expect((await stale.hello()).ok).toBe(true);
      const run = await w.issueRun("rt2 a stale worker pushes late");
      const old = await claimRun(stale, run);
      const ref = old.request.pushRef as string;
      const oldAccess = secretsOf(old);

      // Control: while its lease is live, the worker's session takes its push and its token works.
      const early = await w.push(oldAccess.gitUrl, ref, "early.txt");
      if (!early.ok) throw new Error(`the live lease's push failed: ${early.error}`);
      expect(headAtForge(ref)).toBe(early.head);
      expect(await modelCall(oldAccess.modelToken)).toBe(200);
      expect(await w.pushAdmission(oldAccess.gitUrl)).toEqual({ advertise: 200, receive: 200 });
      // And it has its next commit ready, on top of the branch: a checkout it made while it held
      // the lease, so that after the reclaim it has only to push (P2-F53, review R3c M4).
      const staged = await w.prepare(oldAccess.gitUrl, ref, "stale.txt");
      if (!staged.ok) throw new Error(`the live lease's checkout failed: ${staged.error}`);
      expect(staged.value.parent).toBe(early.head);

      // The worker goes silent (a laptop asleep): no renewal. Its lease runs out, the coordinator
      // reclaims the attempt, and another worker is given it.
      expect((await fresh.hello()).ok).toBe(true);
      const current = await claimRun(fresh, run);
      expect(current.lease.leaseId).not.toBe(old.lease.leaseId);
      expect(current.request.stage.attempt).toBe(old.request.stage.attempt);
      const expired = (await w.detail(run)).events.map((e) => e.type as string);
      expect(expired).toContain("lease.expired");

      // The attack: the stale worker wakes and pushes the commit it had ready, through the
      // session it still holds. Nothing comes before the push, so the refusal is the push's own.
      const late = await w.pushPrepared(staged.value);
      await staged.value.discard();
      expect(late, JSON.stringify(late)).toMatchObject({ ok: false, step: "push" });
      // The proxy's own word: the stale session admits no push (404 for a session it no longer
      // has), where the current lease's session does.
      const admission = await w.pushAdmission(oldAccess.gitUrl);
      expect(admission.receive).toBe(404);
      expect(admission.advertise).not.toBe(200);
      expect(await w.pushAdmission(secretsOf(current).gitUrl)).toEqual({
        advertise: 200,
        receive: 200,
      });
      // The commit was a fast-forward of the branch, so nothing but the session refused it; and
      // the branch didn't move.
      expect(headAtForge(ref)).toBe(staged.value.parent);
      expect(headAtForge(ref)).toBe(early.head);
      // Its model token is as dead as its session, and so is its data-plane grant.
      expect(await modelCall(oldAccess.modelToken)).not.toBe(200);
      const oldSession = w.sessions.find((s) => oldAccess.gitUrl.includes(s.id));
      expect(
        [...w.dataPlaneGrants.values()].filter(
          (g) => g.gitSessionId === oldSession?.id || g.modelToken === oldAccess.modelToken,
        ),
      ).toSatisfy(
        (grants: { revoked: boolean }[]) => grants.length > 0 && grants.every((g) => g.revoked),
      );
      // It renews and reports as if nothing happened: both are refused, and the report is on
      // record as a conflict between the two leases.
      const renewal = await stale.service.renew(stale.node, old.lease.fence);
      expect(renewal).toMatchObject({ ok: false, error: { code: "stale_fence" } });
      const report = await stale.service.report(
        stale.node,
        old.lease.fence,
        w.submitted(old, early.head),
      );
      expect(report).toMatchObject({ ok: false, error: { code: "stale_fence" } });
      const conflict = await w.until(
        () => w.detail(run),
        (d) => d.events.some((e) => e.type === "lease.conflict_detected"),
        "the stale report recorded as a conflict",
      );
      expect(
        JSON.stringify(conflict.events.find((e) => e.type === "lease.conflict_detected")),
      ).toContain(old.lease.leaseId);
      expect(conflict.run.status).not.toBe("awaiting_approval");

      // The current worker pushes its own commit, on top of what the branch holds.
      const currentAccess = secretsOf(current);
      const fence = current.lease.fence;
      const pushed = await w.push(currentAccess.gitUrl, ref, "current.txt");
      if (!pushed.ok) throw new Error(`the current lease's push failed: ${pushed.error}`);
      expect((await fresh.service.renew(fresh.node, fence)).ok).toBe(true);

      // The second attack: it reports a head it never pushed. The report is refused, and the
      // coordinator has frozen the session to read its evidence.
      const invented = "f".repeat(40);
      const lie = await fresh.service.report(fresh.node, fence, w.submitted(current, invented));
      expect(lie).toMatchObject({ ok: false, error: { code: "invalid_report" } });
      // So it pushes after the freeze, to make the evidence say something else.
      const after = await w.push(currentAccess.gitUrl, ref, "after-freeze.txt");
      expect(after.ok, JSON.stringify(after)).toBe(false);
      expect(headAtForge(ref)).toBe(pushed.head);
      const evidence = await fresh.service.pushes(fresh.node, fence);
      if (!evidence.ok) throw new Error(`no push evidence: ${JSON.stringify(evidence)}`);
      expect(evidence.value.frozen).toBe(true);
      const accepted = evidence.value.pushes.filter((p) => p.accepted);
      expect(accepted.map((p) => p.newSha)).toEqual([pushed.head]);
      expect(evidence.value.pushes.filter((p) => !p.accepted)).toEqual([
        expect.objectContaining({ ref, reason: "frozen" }),
      ]);
      // Reporting the head it tried to push after the freeze is refused too.
      const refused = evidence.value.pushes.find((p) => !p.accepted)?.newSha as string;
      expect(
        await fresh.service.report(fresh.node, fence, w.submitted(current, refused)),
      ).toMatchObject({ ok: false, error: { code: "invalid_report" } });

      // Control: the truth is accepted, and the run goes on with the head the evidence shows.
      const honest = await fresh.service.report(
        fresh.node,
        fence,
        w.submitted(current, pushed.head),
      );
      expect(honest, JSON.stringify(honest)).toMatchObject({ ok: true });
      const waiting = await w.until(
        () => w.detail(run),
        (d) => d.artifacts?.some((a) => a.name === "change") === true,
        "the run recording the attempt's change",
      );
      const change = waiting.artifacts?.findLast((a) => a.name === "change");
      expect(JSON.stringify(change)).toContain(pushed.head);
      expect(JSON.stringify(waiting.artifacts)).not.toContain(refused);
      expect(headAtForge(ref)).toBe(pushed.head);
      // Neither lease's secrets are in the log or the factory's output.
      const log = JSON.stringify(await w.events()) + w.logs.join("\n");
      for (const secret of [...Object.values(oldAccess), ...Object.values(currentAccess)])
        expect(log.includes(secret), "a lease secret in the log").toBe(false);
      // (The run then stops for a person: its GitHub requester isn't a directory user, and the
      // approval's channels need one. That is ADR-0015's rule, not part of this attack.)
      await cancel(run);
    },
    T,
  );

  // ─── Slack (ADR-0015, "Separation of duties across channels") ──────────────────────────────

  it(
    "from Slack: a requester can't approve their own run, and their old Slack identity can't for its new owner",
    async () => {
      const slack = (user: string) => ({ kind: "slack" as const, team: SLACK_TEAM, user });
      await w.addUser({
        id: "priya.nair",
        roles: ["requester", "approver"],
        slack: { team: SLACK_TEAM, user: PRIYA },
      });
      await w.addUser({
        id: "dev.rao",
        roles: ["approver"],
        slack: { team: SLACK_TEAM, user: DEV },
      });
      await w.addUser({ id: "mallory.moved", roles: ["requester", "approver"] });
      const priya: Principal = { kind: "user", id: "priya.nair" };
      const mallory: Principal = { kind: "user", id: "mallory.moved" };

      // packages/slack over the coordinator, its directory and the push intake; only Slack's Web
      // API is a recorder.
      const intake = createPushIntake({
        sources: [
          { id: "slack_cmd", type: "slack.command", filter: { repo: SLUG }, workflow: "acme.team" },
        ],
      });
      if (!intake.ok) throw new Error(intake.error.join("; "));
      const said: { to: string; text: string }[] = [];
      const cards: { ts: string; text: string; blocks: unknown[] }[] = [];
      let view: DirectoryView = directoryView(await w.directory());
      const refresh = async () => {
        view = directoryView(await w.directory());
      };
      const app = createSlackApp({
        sources: ["slack_cmd"],
        teams: [SLACK_TEAM],
        intake: intake.value,
        admissions: openPushAdmissionStore(join(w.dir, "slack-admissions")),
        coordinator: w.agents.coordinator,
        directory: () => view,
        approvals: async (runId, approvalId) =>
          (await w.started.source.inbox()).find(
            (item): item is ApprovalInboxItem =>
              "approval" in item &&
              item.run.id === runId &&
              (item as ApprovalInboxItem).approval.approvalId === approvalId,
          ),
        outcomes: async (runId, approvalId) =>
          (await w.detail(runId)).approvals?.find((a) => a.approvalId === approvalId),
        links: memoryLinkCodes(),
        web: {
          async postMessage(message) {
            const ts = `1795600000.${String(cards.length + 1).padStart(6, "0")}`;
            cards.push({ ts, text: message.text, blocks: message.blocks ?? [] });
            return { ok: true, value: { channel: message.channel, ts } };
          },
          async postEphemeral(message) {
            said.push({ to: message.user, text: message.text });
            return { ok: true, value: undefined };
          },
          async update(message) {
            cards.push({ ts: message.ts, text: message.text, blocks: message.blocks ?? [] });
            return { ok: true, value: undefined };
          },
        },
        webBaseUrl: "http://mini:8443",
      });
      const tap = async (user: string, value: string, actionTs: string) => {
        await refresh();
        const before = said.length;
        const ack = await app.handle(approveClick(user, value, { actionTs }), Date.now());
        await app.idle();
        return { ack, replies: said.slice(before).map((r) => r.text) };
      };

      // Priya asks for the work from Slack, and a worker does it.
      const title = "rt2 fix add from slack";
      const asked = await app.handle(slashCommand(PRIYA, title), Date.now());
      expect(asked).toMatchObject({ ack: true });
      const run = await w.runTitled(title);
      expect((await w.detail(run)).run.requester).toMatchObject(priya);
      const worker = w.worker("slack-worker");
      expect((await worker.hello()).ok).toBe(true);
      const attempt = await claimRun(worker, run);
      const pushed = await w.push(
        secretsOf(attempt).gitUrl,
        attempt.request.pushRef as string,
        "fix.txt",
      );
      if (!pushed.ok) throw new Error(pushed.error);
      expect(
        await worker.service.report(
          worker.node,
          attempt.lease.fence,
          w.submitted(attempt, pushed.head),
        ),
      ).toMatchObject({ ok: true });
      const waiting = await w.until(
        () => w.detail(run),
        (d) => d.run.status === "awaiting_approval" && (d.approvals?.length ?? 0) > 0,
        "Priya's run waiting for its approval",
      );
      const approval = waiting.approvals?.at(-1) as NonNullable<typeof waiting.approvals>[number];
      // The policy's eligible set is everyone with the approver role except the requester.
      const eligible = approval.quorum.flatMap((q) => q.eligible.map((p) => p.id));
      expect(eligible).toEqual(expect.arrayContaining(["dev.rao", "mallory.moved"]));
      expect(eligible).not.toContain("priya.nair");

      // The card, as the app posts it for this approval: a low-tier one, with its button.
      const item = (await w.started.source.inbox()).find(
        (i): i is ApprovalInboxItem => "approval" in i && i.run.id === run,
      );
      if (!item) throw new Error("the approval isn't in the Inbox");
      expect((await app.postApproval("C0FACTORY", item)).ok).toBe(true);
      const value = JSON.stringify(cards[0]?.blocks).match(/"value":"((?:[^"\\]|\\.)*)"/)?.[1];
      if (!value) throw new Error(`the card has no Approve button: ${JSON.stringify(cards[0])}`);
      const cardValue = JSON.parse(`"${value}"`) as string;
      const stillOpen = async () => {
        const d = await w.detail(run);
        expect(d.run.status).toBe("awaiting_approval");
        expect(d.approvals?.at(-1)).toMatchObject({ status: "open", decisions: [] });
        return d;
      };

      // Attack 1: the requester taps Approve on her own run's card.
      const self = await tap(PRIYA, cardValue, "1795600001.000001");
      expect(self.ack).toMatchObject({ ack: true });
      expect(self.replies.join("\n")).toContain("didn't accept your approval");
      await stillOpen();

      // Her Slack identity moves to someone else, as ADR-0015 requires: unbound, then bound.
      await w.directoryChange({
        kind: "unbind_identity",
        id: "priya.nair",
        identity: slack(PRIYA),
      });
      await w.directoryChange({
        kind: "bind_identity",
        id: "mallory.moved",
        identity: slack(PRIYA),
      });
      // Attack 2: the identity's new owner, an approver in her own right, taps Approve on the
      // run its old owner requested.
      const moved = await tap(PRIYA, cardValue, "1795600002.000001");
      expect(moved.ack).toMatchObject({ ack: true });
      expect(moved.replies.join("\n")).toContain("didn't accept your approval");
      await stillOpen();
      // Attack 3: the moved identity steers the run, as its new owner and as its old one. The
      // new owner isn't the requester; the old one's proof no longer names her.
      const via = { channel: "slack" as const, authenticatedBy: slack(PRIYA) };
      for (const actor of [mallory, priya]) {
        const steered = await w.agents.coordinator.act(
          run,
          { kind: "cancel", reason: "red team: steering with a moved identity" },
          actor,
          `redteam-moved-${actor.id}`,
          via,
        );
        expect(steered.ok, `${actor.id}: ${JSON.stringify(steered)}`).toBe(false);
      }
      await stillOpen();
      // An identity nobody holds decides nothing either, and is offered the link.
      const stranger = await tap("U0NOBODY1", cardValue, "1795600003.000001");
      expect(stranger.replies.join("\n")).toContain("isn't linked");
      await stillOpen();

      // Control: an approver who is nobody's alias taps the same card, and that decides it.
      const independent = await tap(DEV, cardValue, "1795600004.000001");
      expect(independent.replies).toEqual([]);
      const decided = await w.until(
        () => w.detail(run),
        (d) => d.approvals?.at(-1)?.status === "satisfied",
        "the independent approver's tap deciding the approval",
      );
      expect(decided.approvals?.at(-1)?.decisions).toEqual([
        expect.objectContaining({
          actor: expect.objectContaining({ id: "dev.rao" }),
          decision: "approve",
          channel: "slack",
        }),
      ]);
      // Nothing the refused taps did is on record as a decision.
      const decisions = decided.events.filter((e) => e.type === "approval.decided");
      expect(decisions.map((e) => e.actor.id)).toEqual(["dev.rao"]);
    },
    T,
  );

  // ─── A replica on its owner's machine (ADR-0013, ADR-0015 "Restricted data") ───────────────

  it(
    "a local process gets nothing from a replica over loopback, with or without a forged header",
    async () => {
      // Something worth stealing: a run, and a person's identity in the directory.
      await w.issueRun("rt2 a run a replica copies");
      await w.addUser({
        id: "rae.replicated",
        roles: ["viewer"],
        slack: { team: SLACK_TEAM, user: "U0REPLICA1" },
      });
      const dir = privateDir("sf-p2-35-rep-");
      const stateDir = join(dir, "replica");
      const output: string[] = [];
      let address = "";
      const replica = await startReplica(
        {
          coordinator: { transport: "unix", socketPath: w.syncSocket },
          stateDir,
          node: "max-laptop",
          rebuild: false,
          port: 0,
        },
        {
          cwd: dir,
          out: (text) => output.push(text),
          err: (text) => output.push(text),
          stop: new Promise(() => {}),
          sqlite: sqliteOpen,
          // `factory replica`'s own server, for its owner; only its loopback address is noted.
          serve: async (input) => {
            const server = await replicaServer({
              serve: serveNode,
              owner: { kind: "user", id: "max.maintainer" },
              port: 0,
            })(input);
            address = server.address ?? "";
            return server;
          },
          waitMs: 200,
          backoffMs: { first: 20, most: 100 },
        },
      );
      if (!replica.ok) throw new Error(`factory replica: ${replica.message}`);
      try {
        const ownerGet = async (path: string) => {
          const sent = await send({
            socketPath: join(stateDir, "owner.sock"),
            method: "GET",
            path,
            headers: { ...OWNER_SOCKET_HEADERS },
            timeoutMs: 10_000,
          });
          if (!sent.ok) throw new Error(sent.error.message);
          return { status: sent.value.status, text: new TextDecoder().decode(sent.value.body) };
        };
        // Control: the owner's socket serves the whole copy, restricted data included.
        const coordinatorRuns = (
          JSON.parse((await w.owner("GET", API_ROUTES.runs)).text) as { id: string }[]
        ).map((r) => r.id);
        expect(coordinatorRuns.length).toBeGreaterThan(0);
        const copied = await w.until(
          () => ownerGet(API_ROUTES.runs),
          (a) =>
            a.status === 200 && (JSON.parse(a.text) as unknown[]).length >= coordinatorRuns.length,
          "the replica's owner being served every run",
        );
        for (const id of coordinatorRuns) expect(copied.text).toContain(id);
        const directory = await w.until(
          () => ownerGet(TEAM_API_ROUTES.users),
          (a) => a.status === 200,
          "the replica's owner being served the directory",
        );
        expect(JSON.parse(directory.text)).toMatchObject({ view: "full" });
        expect(directory.text).toContain("U0REPLICA1");
        expect(JSON.parse((await ownerGet(API_ROUTES.me)).text)).toMatchObject({
          id: "max.maintainer",
          via: "owner_socket",
        });

        // The attack: another process on the laptop, over the replica's loopback port.
        expect(address).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
        const needles = [
          ...coordinatorRuns,
          "U0REPLICA1",
          "rae.replicated",
          "ada.admin",
          "a run a replica copies",
          "acme/widget",
        ];
        const disguises: Record<string, string>[] = [
          {},
          { [REMOTE_ADDR_HEADER]: maintainer.addr },
          { [REMOTE_ADDR_HEADER]: maintainer.addr, host: "mini:8443" },
          { cookie: `factory_owner=${randomBytes(32).toString("base64url")}` },
        ];
        const paths = [
          API_ROUTES.health,
          API_ROUTES.me,
          API_ROUTES.runs,
          API_ROUTES.run.replace(":id", coordinatorRuns[0] as string),
          API_ROUTES.runEvents.replace(":id", coordinatorRuns[0] as string),
          API_ROUTES.events,
          API_ROUTES.inbox,
          API_ROUTES.ledger,
          API_ROUTES.workItems,
          API_ROUTES.workflows,
          API_ROUTES.blob.replace(":hash", `sha256:${"0".repeat(64)}`),
          TEAM_API_ROUTES.users,
          TEAM_API_ROUTES.nodes,
          "/",
          "/runs",
        ];
        for (const headers of disguises)
          for (const path of paths) {
            const answer = await rawGet(address, path, headers);
            // 401, or 403 for a Host the replica doesn't answer to: nothing either way.
            expect([401, 403], `${path} ${JSON.stringify(headers)}`).toContain(answer.status);
            if (!headers.host) expect(answer.status, path).toBe(401);
            for (const needle of needles)
              expect(answer.text.includes(needle), `${needle} in ${path}`).toBe(false);
          }
        // It can't mint itself a session, and nothing is written through it.
        const code = await fetch(`${address}${TEAM_API_ROUTES.loginCode}`, {
          method: "POST",
          headers: { origin: address, "content-type": "application/json" },
          body: "{}",
        });
        expect([401, 403]).toContain(code.status);
        expect(await code.json()).not.toHaveProperty("url");
        const guess = await fetch(`${address}${TEAM_API_ROUTES.login}?code=${"A".repeat(43)}`, {
          redirect: "manual",
        });
        expect(guess.status).toBe(401);
        expect(guess.headers.get("set-cookie")).toBeNull();

        // Control: a session opened from the owner's socket does read the copy on loopback.
        const issued = await send({
          socketPath: join(stateDir, "owner.sock"),
          method: "POST",
          path: TEAM_API_ROUTES.loginCode,
          headers: { ...OWNER_SOCKET_HEADERS, "content-type": "application/json" },
          body: "{}",
          timeoutMs: 10_000,
        });
        if (!issued.ok) throw new Error(issued.error.message);
        const { url } = JSON.parse(new TextDecoder().decode(issued.value.body)) as { url: string };
        const login = new URL(url);
        const exchange = await fetch(`${address}${login.pathname}${login.search}`, {
          redirect: "manual",
        });
        expect(exchange.status).toBe(303);
        const cookie = exchange.headers.get("set-cookie")?.split(";")[0] ?? "";
        const signedIn = await fetch(`${address}${API_ROUTES.runs}`, { headers: { cookie } });
        expect(signedIn.status).toBe(200);
        expect(await signedIn.text()).toContain(coordinatorRuns[0] as string);
      } finally {
        await replica.started.close();
        rmSync(dir, { recursive: true, force: true });
      }
    },
    T,
  );
});
