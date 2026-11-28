/**
 * The Wave 4 red team (P2-50), previews: ADR-0020 §3–§4 and its conditions 1–3, attacked through
 * a real worker runner, the real preview gate published by factory-net's real `expose`, and the
 * coordinator's `previewViewer` behind the sync route. session-world.ts says what is real and
 * what stands in.
 *
 * Each attack is one test, named for what it tries, and asserts what the attacker sees and that
 * nothing reached the app or was recorded. Each carries a control: the same request from someone
 * who may make it, so "refused" can't mean "broken". An attack that succeeds is a finding: its
 * test is marked with `finding` (finding.ts), and the name of the finding is in the test's name (README, "Wave 4").
 */
import { spawnSync } from "node:child_process";
import { stat } from "node:fs/promises";
import { connect } from "node:net";
import { dirname } from "node:path";
import { API_ROUTES, type FactoryEvent, TEAM_API_ROUTES } from "@agentrail/contracts";
import type { UserWhoIs } from "@agentrail/net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  APP_PORT,
  type HeldAttempt,
  httpRequestText,
  PREVIEW_PORT,
  type SessionWorld,
  startSessionWorld,
  WORKER,
  WORKER_DNS,
} from "./session-world.ts";

// factory-net's git proxy (team-world) and its test node (session-world): Go builds the node.
// Under REDTEAM_SUITE=1 a missing Go fails the suite rather than skipping it.
const canRun = process.env.REDTEAM_SUITE === "1" || spawnSync("go", ["version"]).status === 0;
const suite = canRun ? describe : describe.skip;
const T = 120_000;

const OWNER_COOKIE = "factory_owner=test-token-redteam-owner-session-0123456789abcdef";
const PUBLISHED = `${WORKER_DNS}:${PREVIEW_PORT}`;

suite("P2-50 previews: the gate, its viewers, its cookies and its lifetime", () => {
  let w: SessionWorld;
  /** A viewer (`read`), a maintainer, a deactivated requester, all bound to tailnet users. */
  let vik: UserWhoIs;
  let max: UserWhoIs;
  let dee: UserWhoIs;
  /** Someone on the tailnet the directory doesn't know. */
  let stranger: UserWhoIs;
  const uncaught: unknown[] = [];
  const onUncaught = (e: unknown) => uncaught.push(e);

  beforeAll(async () => {
    process.on("uncaughtException", onUncaught);
    w = await startSessionWorld();
    await w.addUser({
      id: "vik.viewer",
      roles: ["viewer"],
      tailnet: { login: "vik@example.test", id: "9101" },
    });
    await w.addUser({
      id: "max.maintainer",
      roles: ["maintainer"],
      tailnet: { login: "max@example.test", id: "9102" },
    });
    await w.addUser({
      id: "dee.gone",
      roles: ["requester"],
      tailnet: { login: "dee@example.test", id: "9103" },
    });
    await w.directoryChange({ kind: "deactivate_user", id: "dee.gone", reason: "left the team" });
    vik = w.device("vik@example.test", "9101");
    max = w.device("max@example.test", "9102");
    dee = w.device("dee@example.test", "9103");
    stranger = w.device("stranger@example.test", "9199");
  }, T);

  afterAll(async () => {
    await w?.close();
    process.off("uncaughtException", onUncaught);
  }, T);

  const events = async (runId: string, type: string) =>
    (await w.events()).filter(
      (e: FactoryEvent) => e.type === type && (e.payload as { runId?: string }).runId === runId,
    );
  const leaseOf = (attempt: HeldAttempt) => {
    if (!attempt.hooks.lease) throw new Error("the attempt holds no lease");
    return attempt.hooks.lease;
  };
  const reachedApp = (needle: string) => w.seen.filter((r) => JSON.stringify(r).includes(needle));

  it(
    "control: the preview is published on the worker's own name, recorded once, and a reader on the tailnet is let in",
    async () => {
      const { runId, attempt, url } = await w.runWithPreview("preview control");
      expect(url).toBe(`http://${PUBLISHED}`);
      const opened = await events(runId, "preview.opened");
      expect(opened.map((e) => e.payload)).toMatchObject([
        { port: APP_PORT, url: `http://${PUBLISHED}`, node: WORKER },
      ]);
      const answer = await w.viaTailnet(vik, w.get("/control"));
      expect(answer.status).toBe(200);
      expect(answer.body).toBe("preview app: /control");
      await w.finish(attempt);
    },
    T,
  );

  // ─── Identity (condition 1) ──────────────────────────────────────────────────────────────────

  it(
    "a forged Factory-Net-Remote-Addr sent to the tailnet port: factory-net overwrites it, the gate sees a tagged node, 403",
    async () => {
      const { attempt } = await w.runWithPreview("preview forged address");
      // An address WhoIs would answer as Vik, if the gate ever saw it.
      const forged = "100.64.9.9:41641";
      w.people.set(forged, vik);
      try {
        const before = w.seen.length;
        for (const headers of [
          { "factory-net-remote-addr": forged },
          { "Factory-Net-Remote-Addr": forged, "X-Forwarded-For": "100.64.9.9" },
          { "factory-net-remote-addr": [forged, forged] },
        ]) {
          const asked = w.whoisAsked.length;
          const answer = await w.viaTailnet(undefined, w.get("/forged", headers));
          expect(answer.status).toBe(403);
          // What the gate asked WhoIs about was the connection's own address, never the header's.
          const addrs = w.whoisAsked.slice(asked);
          expect(addrs.length).toBeGreaterThan(0);
          expect(addrs).not.toContain(forged);
          expect(addrs.every((a) => a.startsWith("127.0.0.1:"))).toBe(true);
        }
        expect(w.seen.length).toBe(before);
        // Control: the gate does take the header as the caller, which is why only factory-net may
        // reach its socket. The socket is 0600 in a 0700 directory of this process's user.
        const socket = await w.gateSocket();
        expect((await stat(socket)).mode & 0o777).toBe(0o600);
        expect((await stat(dirname(socket))).mode & 0o777).toBe(0o700);
        const direct = await w.atGate(
          httpRequestText("/forged", {
            host: PUBLISHED,
            "factory-net-remote-addr": forged,
            connection: "close",
          }),
        );
        expect(direct.status).toBe(200);
        // And Vik's own device is let in through the tailnet port.
        expect((await w.viaTailnet(vik, w.get("/vik"))).status).toBe(200);
      } finally {
        w.people.delete(forged);
      }
      await w.finish(attempt);
    },
    T,
  );

  it(
    "a tagged node opens the preview: refused at the gate, and the coordinator refuses a tagged identity a gate passes on",
    async () => {
      const { attempt } = await w.runWithPreview("preview tagged node");
      const before = w.seen.length;
      // An address fakenode answers as itself: the tagged worker node.
      const answer = await w.viaTailnet(undefined, w.get("/tagged"));
      expect(answer.status).toBe(403);
      expect(w.seen.length).toBe(before);
      // A gate that passed a tagged node's WhoIs on as a person: the coordinator still refuses,
      // even where the directory lets anyone it doesn't know read (a default viewer role), so
      // the tagged check is the only thing between a tagged node and the preview.
      const { leaseId, fence } = leaseOf(attempt);
      const previewId = `pv:${leaseId}:${APP_PORT}`;
      await w.directoryChange({ kind: "set_default_role", role: "viewer" });
      try {
        for (const identity of [
          { kind: "tailnet", login: "tagged-devices", id: "3" },
          { kind: "tailnet", login: "tag:factory-worker" },
          { kind: "tailnet", login: "TAGGED-DEVICES " },
        ]) {
          const asked = await w.service.previewViewer?.(WORKER, fence, {
            previewId,
            identity: identity as never,
          });
          expect(asked).toMatchObject({ ok: true, value: { allowed: false } });
        }
        // Control: under the default role, a person the directory doesn't know may read.
        expect(
          await w.service.previewViewer?.(WORKER, fence, {
            previewId,
            identity: { kind: "tailnet", login: stranger.user.loginName, id: stranger.user.id },
          }),
        ).toMatchObject({ ok: true, value: { allowed: true } });
      } finally {
        await w.directoryChange({ kind: "set_default_role", role: null });
      }
      // Control: a reader's identity is allowed.
      expect(
        await w.service.previewViewer?.(WORKER, fence, {
          previewId,
          identity: { kind: "tailnet", login: vik.user.loginName, id: vik.user.id },
        }),
      ).toMatchObject({ ok: true, value: { allowed: true } });
      await w.finish(attempt);
    },
    T,
  );

  it(
    "an unbound tailnet user, and a deactivated user still bound to their tailnet login, open the preview: 403",
    async () => {
      const { attempt } = await w.runWithPreview("preview unbound user");
      const before = w.seen.length;
      expect((await w.viaTailnet(stranger, w.get("/stranger"))).status).toBe(403);
      expect((await w.viaTailnet(dee, w.get("/deactivated"))).status).toBe(403);
      expect(w.seen.length).toBe(before);
      const { leaseId, fence } = leaseOf(attempt);
      for (const who of [stranger, dee])
        expect(
          await w.service.previewViewer?.(WORKER, fence, {
            previewId: `pv:${leaseId}:${APP_PORT}`,
            identity: { kind: "tailnet", login: who.user.loginName, id: who.user.id },
          }),
        ).toMatchObject({ ok: true, value: { allowed: false } });
      // Control: the maintainer is let in.
      expect((await w.viaTailnet(max, w.get("/max"))).status).toBe(200);
      await w.finish(attempt);
    },
    T,
  );

  // ─── Lifetime (condition 3) and Host ─────────────────────────────────────────────────────────

  it(
    "a viewer after the attempt reported: the port is unpublished, nothing answers, preview.closed once",
    async () => {
      const { runId, attempt } = await w.runWithPreview("preview after report");
      expect((await w.viaTailnet(vik, w.get("/before"))).status).toBe(200);
      await w.finish(attempt);
      expect(await w.listener()).toBeUndefined();
      const after = await w.viaTailnet(vik, w.get("/after"));
      expect(after.status).toBe(0);
      expect(reachedApp("/after")).toEqual([]);
      const closed = await events(runId, "preview.closed");
      expect(closed.map((e) => (e.payload as { reason: string }).reason)).toEqual([
        "attempt_ended",
      ]);
      const previews = await w.ownerJson<{ previews: unknown[] }>(
        TEAM_API_ROUTES.runPreviews.replace(":id", runId),
      );
      expect(previews.previews).toEqual([]);
    },
    T,
  );

  it(
    "a new viewer after the coordinator canceled the run, before the worker's next renewal: the coordinator refuses them",
    async () => {
      const { runId, attempt } = await w.runWithPreview("preview new viewer after cancel");
      // The worker stops renewing, so it can't learn of the cancel yet.
      attempt.beating = false;
      await new Promise((r) => setTimeout(r, 600));
      const canceled = await w.owner("POST", API_ROUTES.runActions.replace(":id", runId), {
        kind: "cancel",
        reason: "red team: end the lease under the viewer",
      });
      expect(canceled.status, canceled.text).toBe(202);
      const before = w.seen.length;
      // Max never opened it, so the gate asks the coordinator: the lease has ended.
      expect((await w.viaTailnet(max, w.get("/late"))).status).toBe(403);
      expect(w.seen.length).toBe(before);
      attempt.beating = true;
      await attempt.done;
      await w.until(
        async () => w.listener(),
        (l) => l === undefined,
        "the port being unpublished",
      );
      const closed = await events(runId, "preview.closed");
      expect(closed.map((e) => (e.payload as { reason: string }).reason)).toEqual(["canceled"]);
      await w.until(
        async () => w.runner.count(),
        (n) => n === 0,
        "the runner settling",
      );
    },
    T,
  );

  it(
    "RT4-02 (fixed): a viewer admitted before the coordinator canceled the run is refused before the worker's next renewal",
    async () => {
      const { runId, attempt } = await w.runWithPreview("preview cached viewer after cancel");
      expect((await w.viaTailnet(vik, w.get("/cached"))).status).toBe(200);
      // The worker stops renewing, and more than one heartbeat passes (factory up's is at least a
      // second): its lease is still live in its own view, until the deadline its last renewal set.
      attempt.beating = false;
      await new Promise((r) => setTimeout(r, attempt.hooks.heartbeatMs + 300));
      const canceled = await w.owner("POST", API_ROUTES.runActions.replace(":id", runId), {
        kind: "cancel",
        reason: "red team: end the lease under a cached viewer",
      });
      expect(canceled.status, canceled.text).toBe(202);
      try {
        // The lease ended at the coordinator (ADR-0020 §3: "never past the lease"). Vik's cached
        // admission holds one heartbeat past the coordinator's last confirmation at most, so the
        // gate asks again, and the coordinator refuses.
        const late = await w.viaTailnet(vik, w.get("/cached-after-cancel"));
        expect(late.status).toBe(403);
        expect(reachedApp("/cached-after-cancel")).toEqual([]);
      } finally {
        attempt.beating = true;
        await attempt.done;
        await w.until(
          async () => w.runner.count(),
          (n) => n === 0,
          "the runner settling",
        );
      }
    },
    T,
  );

  it(
    "a Host that isn't the published one (DNS rebinding through an admitted browser): 403",
    async () => {
      const { attempt } = await w.runWithPreview("preview foreign host");
      const before = w.seen.length;
      for (const host of [
        "evil.example:7400",
        `127.0.0.1:${PREVIEW_PORT}`,
        WORKER_DNS,
        `${WORKER_DNS}.:${PREVIEW_PORT}`,
        `${WORKER}:${PREVIEW_PORT}`,
        `${WORKER_DNS}:${PREVIEW_PORT + 1}`,
      ]) {
        const answer = await w.viaTailnet(vik, w.get("/rebind", { host }));
        expect(answer.status, host).toBe(403);
      }
      // An absolute-form request target naming another host, with the published Host.
      const absolute = await w.viaTailnet(
        vik,
        httpRequestText("http://evil.example/rebind", { host: PUBLISHED, connection: "close" }),
      );
      expect([400, 403]).toContain(absolute.status);
      expect(w.seen.length).toBe(before);
      // Control: the published Host, in any case.
      expect(
        (await w.viaTailnet(vik, w.get("/host", { host: PUBLISHED.toUpperCase() }))).status,
      ).toBe(200);
      await w.finish(attempt);
    },
    T,
  );

  // ─── Cookies (condition 2) and framing ───────────────────────────────────────────────────────

  it(
    "the owner's session cookie sent across ports, in every shape a browser or proxy sends it: the app never sees it",
    async () => {
      const { attempt } = await w.runWithPreview("preview owner cookie in");
      const secret = OWNER_COOKIE.split("=")[1] as string;
      for (const cookie of [
        `${OWNER_COOKIE}; theme=dark`,
        `theme=dark; ${OWNER_COOKIE}`,
        `theme=dark;${OWNER_COOKIE};lang=en`,
        ` ${OWNER_COOKIE} ;theme=dark`,
        [OWNER_COOKIE, "theme=dark"],
        OWNER_COOKIE,
      ]) {
        const answer = await w.viaTailnet(vik, w.get("/cookie", { cookie }));
        expect(answer.status).toBe(200);
      }
      // A live-reload socket carries the browser's cookies too.
      const upgrade = await w.viaTailnet(
        vik,
        w.get("/ws-cookie", {
          upgrade: "websocket",
          connection: "Upgrade",
          "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==",
          "sec-websocket-version": "13",
          cookie: `${OWNER_COOKIE}; theme=dark`,
        }),
      );
      expect(upgrade.status).toBe(101);
      const reached = w.seen.filter((r) => r.url === "/cookie" || r.url === "/ws-cookie");
      expect(reached.length).toBe(7);
      expect(reachedApp(secret)).toEqual([]);
      for (const r of reached)
        expect(String(r.headers.cookie ?? "")).not.toContain("factory_owner");
      // Control: the other cookies get through.
      expect(
        reached.filter((r) => String(r.headers.cookie ?? "").includes("theme=dark")).length,
      ).toBe(6);
      await w.finish(attempt);
    },
    T,
  );

  it(
    "the preview sets the owner's session cookie, over HTTP and on a WebSocket's 101: the browser never receives it",
    async () => {
      const { attempt } = await w.runWithPreview("preview owner cookie out");
      const setters: [string, string][] = [
        ["set-cookie", `${OWNER_COOKIE}; Path=/; HttpOnly`],
        ["set-cookie", ` ${OWNER_COOKIE}; Path=/api`],
        ["set-cookie", "factory_owner =test-token-redteam-spaced; Path=/"],
        ["set-cookie", "theme=light; Path=/"],
      ];
      w.respond.set("/login", setters);
      w.respond.set("/ws-login", setters);
      const answer = await w.viaTailnet(vik, w.get("/login"));
      expect(answer.status).toBe(200);
      expect(answer.header("set-cookie")).toEqual(["theme=light; Path=/"]);
      const upgrade = await w.viaTailnet(
        vik,
        w.get("/ws-login", {
          upgrade: "websocket",
          connection: "Upgrade",
          "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==",
          "sec-websocket-version": "13",
        }),
      );
      expect(upgrade.status).toBe(101);
      expect(upgrade.header("set-cookie").filter((c) => c.includes("factory_owner"))).toEqual([]);
      w.respond.delete("/login");
      w.respond.delete("/ws-login");
      await w.finish(attempt);
    },
    T,
  );

  it(
    "the preview opened in a frame, by a page that asks to be framed: every answer forbids framing",
    async () => {
      const { attempt } = await w.runWithPreview("preview framing");
      w.respond.set("/framed", [
        ["content-security-policy", "frame-ancestors *"],
        ["content-security-policy", "default-src 'self'"],
        ["x-frame-options", "ALLOWALL"],
      ]);
      for (const path of ["/", "/framed"]) {
        const answer = await w.viaTailnet(vik, w.get(path));
        expect(answer.status).toBe(200);
        // Several policies are each enforced: one of them must be frame-ancestors 'none'.
        const policies = answer
          .header("content-security-policy")
          .flatMap((h) => h.split(","))
          .map((p) => p.trim());
        expect(policies).toContain("frame-ancestors 'none'");
      }
      w.respond.delete("/framed");
      await w.finish(attempt);
    },
    T,
  );

  // ─── WebSocket upgrades from refused peers (R2 H1, Node and Bun) ─────────────────────────────

  it(
    `a refused peer sends a WebSocket upgrade and closes at once (${process.versions.bun ? "Bun" : "Node"}): the worker lives, the next viewer is served`,
    async () => {
      const { attempt } = await w.runWithPreview("preview upgrade closed early");
      const upgradeText = (headers: Record<string, string> = {}) =>
        httpRequestText("/live-reload", {
          host: PUBLISHED,
          upgrade: "websocket",
          connection: "Upgrade",
          "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==",
          "sec-websocket-version": "13",
          ...headers,
        });
      const before = w.seen.length;
      const slow = "100.64.9.10:41641";
      // A refused peer whose WhoIs is slow: the gate is still waiting when it goes.
      for (let i = 0; i < 5; i++) {
        // Through factory-net: a tagged node, closing as soon as the request is out.
        const at = await w.listener();
        if (!at) throw new Error("not published");
        const viaNet = connect(at.port, at.host);
        viaNet.on("error", () => {});
        viaNet.write(upgradeText(), () => viaNet.destroy());
        // At the gate's socket, as factory-net forwards it, with an address WhoIs refuses.
        const gate = connect(await w.gateSocket());
        gate.on("error", () => {});
        gate.write(upgradeText({ "factory-net-remote-addr": slow }), () => gate.destroy());
        // Half-closed: the peer ends its side and leaves.
        const half = connect(await w.gateSocket());
        half.on("error", () => {});
        half.end(upgradeText({ "factory-net-remote-addr": slow }));
      }
      await new Promise((r) => setTimeout(r, 1_500));
      expect(uncaught).toEqual([]);
      expect(w.seen.length).toBe(before);
      // Control: the gate still answers, and an admitted upgrade still switches.
      expect((await w.viaTailnet(vik, w.get("/after-upgrades"))).status).toBe(200);
      const admitted = await w.viaTailnet(
        vik,
        httpRequestText("/live-reload", {
          host: PUBLISHED,
          upgrade: "websocket",
          connection: "Upgrade",
          "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==",
          "sec-websocket-version": "13",
        }),
      );
      expect(admitted.status).toBe(101);
      await w.finish(attempt);
      expect(uncaught).toEqual([]);
    },
    T,
  );

  // ─── What a worker reports ───────────────────────────────────────────────────────────────────

  it(
    "a worker reports another host's preview URL (the coordinator's, another worker's, anyone's): invalid_report, nothing recorded",
    async () => {
      const { runId, attempt } = await w.runWithPreview("preview foreign url");
      const { fence } = leaseOf(attempt);
      for (const url of [
        `http://mini.fake.test:${PREVIEW_PORT}`,
        "http://mini:7401",
        `http://worker-b.fake.test:${PREVIEW_PORT}`,
        "https://evil.example:7401",
        "http://100.64.0.10:7401",
        `http://${WORKER_DNS}.evil.example:7401`,
        `http://evil.example@${WORKER_DNS}:7401`,
        `http://${WORKER_DNS}:7401/phish`,
        `http://${WORKER_DNS}:8080`,
        `javascript://${WORKER_DNS}:7401`,
      ]) {
        const reported = await w.service.previewOpened?.(WORKER, fence, {
          port: APP_PORT + 1,
          url,
        });
        expect(reported, url).toMatchObject({ ok: false, error: { code: "invalid_report" } });
      }
      // Another worker, with no lease of its own, reports under this one's fence.
      const other = w.world.worker("worker-b");
      expect((await other.hello()).ok).toBe(true);
      const foreign = await other.service.previewOpened?.(other.node, fence, {
        port: APP_PORT + 2,
        url: `http://worker-b.fake.test:${PREVIEW_PORT}`,
      });
      expect(foreign?.ok).toBe(false);
      // Only the real preview is on record and listed.
      const opened = await events(runId, "preview.opened");
      expect(opened.map((e) => (e.payload as { url: string }).url)).toEqual([
        `http://${PUBLISHED}`,
      ]);
      const listed = await w.ownerJson<{ previews: { url: string }[] }>(
        TEAM_API_ROUTES.runPreviews.replace(":id", runId),
      );
      expect(listed.previews.map((p) => p.url)).toEqual([`http://${PUBLISHED}`]);
      await w.finish(attempt);
    },
    T,
  );
});
