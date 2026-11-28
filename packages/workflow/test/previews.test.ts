/**
 * Previews, the coordinator's half (ADR-0020 §3–§4, P2-40b): `previewOpened` and `previewClosed`
 * record a preview's life under the lease's fence, `previewViewer` answers a worker's preview gate
 * from the team's directory, and whatever is still open is closed in the transaction that ends
 * its lease, once, however the lease ends and across a coordinator restart (condition 3).
 *
 * Workers call the dispatcher's `WorkerService` in-process, as a remote worker behind the relay
 * would. Identities are synthetic.
 */
import type { FactoryEvent, Identity } from "@agentrail/contracts";
import { describe, expect, it } from "vitest";
import { createProjection } from "../../server/src/projection.ts";
import {
  compileFactory,
  type FactoryDocument,
  LEASE_PREVIEWS,
  PREVIEW_PORTS,
  type PreviewViewer,
  type Result,
  type WorkerGrant,
  type WorkerRefusal,
} from "../src/index.ts";
import { type Coordinator, coordinatorFor, ofType, type Worker } from "./dispatch-harness.ts";
import { factoryYaml, loadAgent, owner, requester, runnerYaml } from "./fixture.ts";
import { directoryOption, NODE, PRIYA, seedTeam, tailnet, teamAdmin, VIK } from "./team-fixture.ts";

const sha = (n: number) => n.toString(16).padStart(40, "0");
/** Where the one-process gate serves a preview in solo mode. */
const SOLO_URL = "http://127.0.0.1:7400";
/** What WhoIs proves a tailnet node answers to: its host name and its MagicDNS name. */
const namesOf = (node: string) => [node, `${node}.tail0.example.test`];
/** Where a tailnet worker serves a preview: its own MagicDNS name, on a preview port. */
const TEAM_URL = "https://alice-mbp.tail0.example.test:7400";

type Opened = { previewId: string; port: number; url: string; node: string; leaseId: string };
type Closed = { previewId: string; reason: string; detail?: string };
const payloads = <T>(events: FactoryEvent[], type: string) =>
  ofType(events, type).map((e) => e.payload as T);

/** The events the command keyed `key` recorded, by type. */
async function recordedBy(c: Coordinator, key: string) {
  const ids = new Set((await c.t.engine.core.receipt(key))?.events ?? []);
  return (await c.t.events()).filter((e) => ids.has(e.id)).map((e) => e.type);
}

/** The Wave 4 preview calls, as `worker` under `fence`; `at`: where it says its previews are. */
function previewsOf(worker: Worker, at = SOLO_URL) {
  const service = () => worker.live;
  return {
    open: (fence: Parameters<Worker["renew"]>[0], port = 3000, url = at) => {
      const call = service().previewOpened;
      if (!call) throw new Error("the dispatcher has no previewOpened");
      return call(worker.node, fence, { port, url });
    },
    close: (fence: Parameters<Worker["renew"]>[0], previewId: string, detail?: string) => {
      const call = service().previewClosed;
      if (!call) throw new Error("the dispatcher has no previewClosed");
      return call(worker.node, fence, { previewId, ...(detail ? { detail } : {}) });
    },
    viewer: (fence: Parameters<Worker["renew"]>[0], previewId: string, identity: Identity) => {
      const call = service().previewViewer;
      if (!call) throw new Error("the dispatcher has no previewViewer");
      return call(worker.node, fence, { previewId, identity });
    },
  };
}

/**
 * A coordinator with one worker holding the run's `implement` attempt. With a team directory the
 * worker is on the tailnet, proved by its names, and serves on its MagicDNS name; without one
 * (solo mode) a preview is on loopback.
 */
async function running(
  options: Parameters<typeof coordinatorFor>[0] = {},
  proved: Partial<WorkerGrant> = options.engine?.directory
    ? { tailnetNames: namesOf("alice-mbp") }
    : {},
) {
  const c = await coordinatorFor({ ttlMs: 6_000, ...options });
  if (options.engine?.directory) await seedTeam(c.t.engine);
  const alice = c.worker("alice-mbp", proved);
  await alice.hello();
  const runId = await c.submit(options.engine?.directory ? { requester: PRIYA } : {});
  await c.t.drain();
  const a = await alice.assigned("a-1");
  const url = options.engine?.directory ? TEAM_URL : SOLO_URL;
  const previews = previewsOf(alice, url);
  const previewId = `pv:${a.lease.leaseId}:3000`;
  const opened = async () => payloads<Opened>(await c.t.events(runId), "preview.opened");
  const closed = async () => payloads<Closed>(await c.t.events(runId), "preview.closed");
  /** `RunSummary.previews`, as the server folds the same log. */
  const listed = async () => {
    const projection = createProjection({ owner });
    for (const e of await c.t.events()) projection.apply(e);
    return projection.getRun(runId)?.run.previews ?? [];
  };
  return { c, alice, runId, a, previews, previewId, opened, closed, listed, url };
}

const team = (proved?: Partial<WorkerGrant>) =>
  running({ engine: { directory: directoryOption } }, proved);

describe("previewOpened: preview.opened, once per pv:<leaseId>:<port>, under a live fence", () => {
  it("records the port, the URL and the worker that serves it, and lists it on the run", async () => {
    const { c, alice, runId, a, previews, previewId, opened, listed } = await running();
    c.clock.now += 2_000;
    expect(await previews.open(a.lease.fence)).toEqual({ ok: true, value: { previewId } });
    expect(await opened()).toEqual([
      {
        runId,
        stage: a.request.stage,
        leaseId: a.lease.leaseId,
        previewId,
        port: 3000,
        url: SOLO_URL,
        node: alice.node,
      },
    ]);
    expect(await recordedBy(c, `preview-opened:${previewId}`)).toEqual(["preview.opened"]);
    // `RunSummary.previews` lists the open ones.
    expect(await listed()).toEqual([
      {
        previewId,
        stage: a.request.stage,
        port: 3000,
        url: SOLO_URL,
        openedAt: "2026-11-27T10:00:02.000Z",
      },
    ]);
    expect((await c.t.view(runId)).previews).toMatchObject([{ previewId, node: alice.node }]);
    expect((await c.t.checkLog()).matches).toBe(true);
  });

  it("is idempotent: a retried report, and one naming another URL, record nothing more", async () => {
    const { a, previews, previewId, opened } = await running();
    expect((await previews.open(a.lease.fence)).ok).toBe(true);
    expect(await previews.open(a.lease.fence)).toEqual({ ok: true, value: { previewId } });
    expect(await previews.open(a.lease.fence, 3000, "http://127.0.0.1:7401")).toEqual({
      ok: true,
      value: { previewId },
    });
    expect((await opened()).map((p) => p.url)).toEqual([SOLO_URL]);
    // Another port is another preview, up to the few an attempt may serve.
    for (let i = 1; i < LEASE_PREVIEWS; i++)
      expect((await previews.open(a.lease.fence, 3000 + i)).ok).toBe(true);
    expect(await previews.open(a.lease.fence, 3000 + LEASE_PREVIEWS)).toMatchObject({
      ok: false,
      error: { code: "invalid_report" },
    });
    expect(await opened()).toHaveLength(LEASE_PREVIEWS);
  });

  it("bounds what one lease records: an open preview's failure always, a fifth preview never", async () => {
    const { a, previews, opened, closed, listed } = await running();
    const id = (port: number) => `pv:${a.lease.leaseId}:${port}`;
    // Open and failed count alike: four in all, however they end.
    for (const port of [3000, 3001, 3002])
      expect((await previews.open(a.lease.fence, port)).ok).toBe(true);
    expect((await previews.close(a.lease.fence, id(3000), "The app died.")).ok).toBe(true);
    expect((await previews.close(a.lease.fence, id(4000), "Never published.")).ok).toBe(true);
    expect(await previews.open(a.lease.fence, 3003)).toMatchObject({
      ok: false,
      error: { code: "invalid_report" },
    });
    // A failure of one that never opened, past the four, records nothing; the two still open
    // can always be reported failed.
    expect((await previews.close(a.lease.fence, id(4001), "Never published.")).ok).toBe(true);
    expect((await previews.close(a.lease.fence, id(3001), "The app died.")).ok).toBe(true);
    expect((await previews.close(a.lease.fence, id(3002), "The app died.")).ok).toBe(true);
    expect((await opened()).map((p) => p.port)).toEqual([3000, 3001, 3002]);
    expect((await closed()).map((p) => p.previewId)).toEqual([
      id(3000),
      id(4000),
      id(3001),
      id(3002),
    ]);
    expect(await listed()).toEqual([]);
  });

  it("refuses a port or a URL that isn't a plain origin: no credential, path or query", async () => {
    const { a, previews, opened } = await running();
    for (const port of [80, 1023, 65536, 3000.5, Number.NaN, "3000"])
      expect(await previews.open(a.lease.fence, port as number)).toMatchObject({
        ok: false,
        error: { code: "invalid_report" },
      });
    for (const url of [
      "http://test-user:test-token-preview@127.0.0.1:7400/",
      "http://127.0.0.1:7400/?token=test-token-preview",
      "http://127.0.0.1:7400/#test-token-preview",
      "http://127.0.0.1:7400/open/test-token-preview",
      "ftp://127.0.0.1:7400/",
      "unix:/tmp/preview.sock",
      "127.0.0.1:7400",
      `http://127.0.0.1:7400/${"x".repeat(2100)}`,
      7400,
    ])
      expect(await previews.open(a.lease.fence, 3000, url as string)).toMatchObject({
        ok: false,
        error: { code: "invalid_report" },
      });
    expect(await opened()).toEqual([]);
  });

  it("is fenced: another worker's call, another epoch and an ended lease record nothing", async () => {
    const { c, alice, a, previews, opened } = await running();
    const bob = c.worker("bob-mbp");
    await bob.hello();
    expect(await previewsOf(bob).open(a.lease.fence)).toMatchObject({
      ok: false,
      error: { code: "not_allowed" },
    });
    expect(await previewsOf(bob).open({ ...a.lease.fence, holder: bob.node })).toMatchObject({
      ok: false,
      error: { code: "stale_fence" },
    });
    expect(await previews.open({ ...a.lease.fence, epoch: 9 })).toMatchObject({
      ok: false,
      error: { code: "stale_fence" },
    });
    c.git.push(a.access.git?.id ?? "", a.request.pushRef ?? "", sha(1));
    expect((await alice.report(a.lease.fence, alice.change(a.request, sha(1)))).ok).toBe(true);
    expect(await previews.open(a.lease.fence)).toMatchObject({
      ok: false,
      error: { code: "stale_fence" },
    });
    expect(await opened()).toEqual([]);
  });
});

describe("previewOpened: only on the reporting worker's own name (P2-R2 L3)", () => {
  const refusal = (r: Awaited<ReturnType<ReturnType<typeof previewsOf>["open"]>>) =>
    r.ok ? "recorded" : `${r.error.code}: ${r.error.message}`;

  it("records its own URL: on its MagicDNS name or its host name, in a canonical form", async () => {
    const { a, alice, previews, opened, listed } = await team();
    expect(await previews.open(a.lease.fence)).toEqual({
      ok: true,
      value: { previewId: `pv:${a.lease.leaseId}:3000` },
    });
    // Plain HTTP on its tailnet host name, and a spelling a browser would take for the same host.
    expect((await previews.open(a.lease.fence, 3001, "http://alice-mbp:7401/")).ok).toBe(true);
    expect(
      (await previews.open(a.lease.fence, 3002, "HTTPS://Alice-MBP.tail0.example.test.:7402")).ok,
    ).toBe(true);
    expect((await opened()).map((p) => [p.port, p.url, p.node])).toEqual([
      [3000, "https://alice-mbp.tail0.example.test:7400", alice.node],
      [3001, "http://alice-mbp:7401", alice.node],
      [3002, "https://alice-mbp.tail0.example.test:7402", alice.node],
    ]);
    expect((await listed()).map((p) => p.url)).toEqual([
      "https://alice-mbp.tail0.example.test:7400",
      "http://alice-mbp:7401",
      "https://alice-mbp.tail0.example.test:7402",
    ]);
  });

  it("refuses a worker reporting another host's URL, with the reason, and records nothing", async () => {
    const { c, a, previews, opened, listed } = await team();
    c.worker("bob-mbp", { tailnetNames: namesOf("bob-mbp") });
    for (const url of [
      // Another worker's, the coordinator's, anything else on or off the tailnet.
      "https://bob-mbp.tail0.example.test:7400",
      "http://bob-mbp:7400",
      "https://mini.tail0.example.test:7400",
      "https://evil.example.test:7400",
      "http://100.64.0.7:7400",
      // Names made to look like its own.
      "https://alice-mbp.evil.example.test:7400",
      "https://alice-mbp.tail0.example.test.evil.example.test:7400",
      "https://xalice-mbp.tail0.example.test:7400",
      "https://tail0.example.test:7400",
      // Loopback is this machine's, and in team mode nobody's preview.
      "http://127.0.0.1:7400",
      "http://localhost:7400",
    ]) {
      const answer = await previews.open(a.lease.fence, 3000, url);
      expect(answer).toMatchObject({ ok: false, error: { code: "invalid_report" } });
      expect(refusal(answer)).toContain(
        "not on alice-mbp's own tailnet name (alice-mbp, alice-mbp.tail0.example.test)",
      );
    }
    expect(await opened()).toEqual([]);
    expect(await listed()).toEqual([]);
    // Its own is still taken afterwards: a refusal leaves nothing behind, no receipt either.
    expect((await previews.open(a.lease.fence)).ok).toBe(true);
    expect(await opened()).toHaveLength(1);
  });

  it("refuses a URL with a path, a query or a credential, on its own name too", async () => {
    const { a, previews, opened } = await team();
    for (const url of [
      "https://alice-mbp.tail0.example.test:7400/login",
      "https://alice-mbp.tail0.example.test:7400/a/../b",
      "https://alice-mbp.tail0.example.test:7400/?next=https://evil.example.test",
      "https://alice-mbp.tail0.example.test:7400/#fragment",
      "https://test-user:test-token-preview@alice-mbp.tail0.example.test:7400",
      "https://bob-mbp.tail0.example.test@alice-mbp.tail0.example.test:7400",
    ]) {
      const answer = await previews.open(a.lease.fence, 3000, url);
      expect(refusal(answer)).toBe(
        "invalid_report: A preview's URL is a plain http or https origin, with no credential, path or query.",
      );
    }
    expect(await opened()).toEqual([]);
  });

  it("refuses a port outside the preview range, and takes the range the team uses", async () => {
    const { c, a, previews, opened } = await team();
    expect(PREVIEW_PORTS).toEqual({ first: 7400, last: 7449 });
    for (const url of [
      "https://alice-mbp.tail0.example.test",
      "http://alice-mbp.tail0.example.test",
      "https://alice-mbp.tail0.example.test:443",
      "https://alice-mbp.tail0.example.test:7399",
      "https://alice-mbp.tail0.example.test:7450",
      "https://alice-mbp.tail0.example.test:8080",
    ])
      expect(refusal(await previews.open(a.lease.fence, 3000, url))).toContain(
        "names a port of the preview range, 7400 to 7449",
      );
    expect((await previews.open(a.lease.fence, 3000, `${TEAM_URL.slice(0, -4)}7449`)).ok).toBe(
      true,
    );
    // A team that runs its workers with `--preview-ports 7500-7509` tells the coordinator so.
    c.dispatcher.previewsOn({ first: 7500, last: 7509 });
    expect(refusal(await previews.open(a.lease.fence, 3001))).toContain(
      "names a port of the preview range, 7500 to 7509, not 7400",
    );
    expect(
      (await previews.open(a.lease.fence, 3001, "https://alice-mbp.tail0.example.test:7505")).ok,
    ).toBe(true);
    // A range that isn't one changes nothing.
    c.dispatcher.previewsOn({ first: 80, last: 90 });
    c.dispatcher.previewsOn({ first: 7600, last: 7500 });
    expect(
      (await previews.open(a.lease.fence, 3002, "https://alice-mbp.tail0.example.test:7509")).ok,
    ).toBe(true);
    expect((await opened()).map((p) => p.url)).toEqual([
      "https://alice-mbp.tail0.example.test:7449",
      "https://alice-mbp.tail0.example.test:7505",
      "https://alice-mbp.tail0.example.test:7509",
    ]);
  });

  it("is judged by the grant the worker's latest call proved", async () => {
    const { a, alice, previews, opened } = await team();
    // The transport now proves another name for the node: its old one is no longer its own.
    alice.grant.tailnetNames = ["alice-mbp", "alice-mbp.tail9.example.test"];
    expect(refusal(await previews.open(a.lease.fence))).toContain(
      "not on alice-mbp's own tailnet name (alice-mbp, alice-mbp.tail9.example.test)",
    );
    expect(
      (await previews.open(a.lease.fence, 3000, "https://alice-mbp.tail9.example.test:7400")).ok,
    ).toBe(true);
    expect((await opened()).map((p) => p.url)).toEqual([
      "https://alice-mbp.tail9.example.test:7400",
    ]);
  });

  it("when the transport passes no tailnet name, knows a relay worker by its host name alone", async () => {
    // A worker behind the relay whose grant names no tailnet name: its node id is the tailnet
    // host name the transport proved it by, and nothing else of it is known here.
    const { a, previews, opened } = await team({});
    const answer = await previews.open(a.lease.fence);
    expect(refusal(answer)).toBe(
      "invalid_report: The preview's URL is on alice-mbp.tail0.example.test. This coordinator knows alice-mbp only by its tailnet host name, alice-mbp: its transport passed no other name, so a URL on any other, its MagicDNS name included, can't be checked.",
    );
    expect(refusal(await previews.open(a.lease.fence, 3000, "http://bob-mbp:7400"))).toContain(
      "knows alice-mbp only by its tailnet host name",
    );
    expect(await opened()).toEqual([]);
    expect((await previews.open(a.lease.fence, 3000, "http://alice-mbp:7400")).ok).toBe(true);
    expect((await opened()).map((p) => p.url)).toEqual(["http://alice-mbp:7400"]);
  });

  it("refuses a worker that isn't on the tailnet: no name of its own to serve on", async () => {
    // A worker on this machine's socket in team mode (ADR-0020 §3): no preview, whatever it says.
    const { a, previews, opened } = await team({ relay: false });
    for (const url of ["http://alice-mbp:7400", "http://127.0.0.1:7400", TEAM_URL])
      expect(refusal(await previews.open(a.lease.fence, 3000, url))).toBe(
        "invalid_report: alice-mbp has no tailnet name at this coordinator (it isn't a worker on the tailnet), so it serves no preview.",
      );
    expect(await opened()).toEqual([]);
  });

  it("in solo mode, accepts only http://127.0.0.1 on a preview port", async () => {
    // Whatever names a transport proved: with no team directory, a preview is this machine's.
    const { a, previews, opened } = await running({}, { tailnetNames: namesOf("alice-mbp") });
    for (const url of [
      TEAM_URL,
      "http://alice-mbp:7400",
      "https://127.0.0.1:7400",
      "http://localhost:7400",
      "http://127.0.0.2:7400",
      "http://0.0.0.0:7400",
      "http://[::1]:7400",
      "http://127.0.0.1.evil.example.test:7400",
    ])
      expect(refusal(await previews.open(a.lease.fence, 3000, url))).toContain(
        "In solo mode a preview is served on this machine only: http://127.0.0.1:7400",
      );
    expect(refusal(await previews.open(a.lease.fence, 3000, "http://127.0.0.1:3000"))).toContain(
      "names a port of the preview range",
    );
    expect(
      refusal(await previews.open(a.lease.fence, 3000, "http://127.0.0.1:7400/app")),
    ).toContain("plain http or https origin");
    expect(await opened()).toEqual([]);
    expect((await previews.open(a.lease.fence, 3000, "http://127.0.0.1:7412/")).ok).toBe(true);
    expect((await opened()).map((p) => p.url)).toEqual(["http://127.0.0.1:7412"]);
  });
});

describe("previewClosed: preview.closed with reason failed", () => {
  it("closes an open preview once, with what the worker said", async () => {
    const { c, a, previews, previewId, closed, listed, runId } = await running();
    expect((await previews.open(a.lease.fence)).ok).toBe(true);
    expect(await previews.close(a.lease.fence, previewId, "The app stopped answering.")).toEqual({
      ok: true,
      value: { previewId },
    });
    // A retry, with the same words or others, closes nothing again.
    expect((await previews.close(a.lease.fence, previewId, "The app stopped answering.")).ok).toBe(
      true,
    );
    expect((await previews.close(a.lease.fence, previewId, "Port lost.")).ok).toBe(true);
    expect(await closed()).toEqual([
      {
        runId,
        stage: a.request.stage,
        previewId,
        reason: "failed",
        detail: "The app stopped answering.",
      },
    ]);
    expect(await listed()).toEqual([]);
    expect((await c.t.view(runId)).previews).toBeUndefined();
    expect((await c.t.checkLog()).matches).toBe(true);
  });

  it("records the failure of a preview that never opened, and an opening that arrives late opens nothing", async () => {
    const { a, previews, previewId, opened, closed, listed } = await running();
    expect(
      (await previews.close(a.lease.fence, previewId, "The port couldn't be published.")).ok,
    ).toBe(true);
    expect((await closed()).map((p) => [p.previewId, p.reason])).toEqual([[previewId, "failed"]]);
    // Its opening, sent before the failure and delivered after it.
    expect(await previews.open(a.lease.fence)).toMatchObject({
      ok: false,
      error: { code: "invalid_report" },
    });
    expect(await opened()).toEqual([]);
    expect(await listed()).toEqual([]);
  });

  it("closes only a preview of the caller's own lease", async () => {
    const { c, a, previews, previewId, closed } = await running();
    const bob = c.worker("bob-mbp");
    await bob.hello();
    expect((await previews.open(a.lease.fence)).ok).toBe(true);
    expect(await previewsOf(bob).close(a.lease.fence, previewId)).toMatchObject({
      ok: false,
      error: { code: "not_allowed" },
    });
    for (const other of [
      "pv:r_other:implement:1:g1e1:3000",
      "pv:3000",
      "preview",
      previewId.slice(3),
    ])
      expect(await previews.close(a.lease.fence, other)).toMatchObject({
        ok: false,
        error: { code: "invalid_report" },
      });
    expect(await closed()).toEqual([]);
  });
});

describe("previewViewer: who the coordinator lets a worker's preview gate admit", () => {
  const allowed = (r: Result<PreviewViewer, WorkerRefusal> | undefined) =>
    r?.ok ? r.value.allowed : `refused: ${r?.error.code}`;

  it("allows a directory user who may read the run, by their tailnet identity", async () => {
    const { a, previews, previewId } = await team();
    expect((await previews.open(a.lease.fence)).ok).toBe(true);
    // A viewer may read every run; so may its requester and a maintainer.
    expect(await previews.viewer(a.lease.fence, previewId, NODE.vik)).toEqual({
      ok: true,
      value: { allowed: true, principal: VIK },
    });
    expect(await previews.viewer(a.lease.fence, previewId, NODE.priya)).toEqual({
      ok: true,
      value: { allowed: true, principal: PRIYA },
    });
    expect(allowed(await previews.viewer(a.lease.fence, previewId, NODE.max))).toBe(true);
  });

  it("refuses a tagged node, whatever the directory's default role", async () => {
    const { c, a, previews, previewId } = await team();
    expect((await previews.open(a.lease.fence)).ok).toBe(true);
    await teamAdmin(c.t.engine)({ kind: "set_default_role", role: "viewer" });
    for (const node of [
      tailnet("tagged-devices", "9001"),
      tailnet("Tagged-Devices", "9001"),
      tailnet("tag:factory-worker", "9002"),
      { kind: "tailnet", login: "" },
      { kind: "tailnet" },
      { kind: "tailnet", login: "worker@example.test", id: "" },
      { kind: "tagged", tags: ["tag:factory-worker"] },
      null,
    ]) {
      const answer = await previews.viewer(a.lease.fence, previewId, node as Identity);
      expect(answer).toMatchObject({ ok: true, value: { allowed: false } });
      expect(answer.ok && !answer.value.allowed && answer.value.reason).toContain("tagged node");
    }
    // A person arrives over the tailnet: an identity of another channel names nobody here.
    expect(
      allowed(
        await previews.viewer(a.lease.fence, previewId, { kind: "github", login: "vik", id: 6 }),
      ),
    ).toBe(false);
  });

  it("refuses an unbound identity with no default role, and admits it once the team sets one", async () => {
    const { c, a, previews, previewId } = await team();
    expect((await previews.open(a.lease.fence)).ok).toBe(true);
    const stranger = tailnet("sam@example.test", "777");
    expect(await previews.viewer(a.lease.fence, previewId, stranger)).toEqual({
      ok: true,
      value: {
        allowed: false,
        reason: "The directory gives that identity no role that may read this run.",
      },
    });
    // A bound login presented with another stable id is another account: nobody the team knows.
    expect(
      allowed(await previews.viewer(a.lease.fence, previewId, tailnet("vik@example.test", "000"))),
    ).toBe(false);
    const admin = teamAdmin(c.t.engine);
    await admin({ kind: "set_default_role", role: "viewer" });
    expect(await previews.viewer(a.lease.fence, previewId, stranger)).toEqual({
      ok: true,
      value: { allowed: true, principal: { kind: "user", id: "tailnet/sam@example.test" } },
    });
    // The directory is read each time: a user deactivated since is refused at the next check.
    expect(allowed(await previews.viewer(a.lease.fence, previewId, NODE.vik))).toBe(true);
    await admin({ kind: "set_default_role", role: null });
    await admin({ kind: "deactivate_user", id: VIK.id, reason: "Left the team." });
    expect(allowed(await previews.viewer(a.lease.fence, previewId, NODE.vik))).toBe(false);
    expect(allowed(await previews.viewer(a.lease.fence, previewId, stranger))).toBe(false);
  });

  it("refuses a preview that isn't open: never opened, closed by its worker, or another lease's", async () => {
    const { a, previews, previewId } = await team();
    expect(await previews.viewer(a.lease.fence, previewId, NODE.vik)).toEqual({
      ok: true,
      value: { allowed: false, reason: "That preview isn't open under this lease." },
    });
    expect((await previews.open(a.lease.fence)).ok).toBe(true);
    expect(allowed(await previews.viewer(a.lease.fence, previewId, NODE.vik))).toBe(true);
    expect(
      allowed(await previews.viewer(a.lease.fence, `pv:${a.lease.leaseId}:3001`, NODE.vik)),
    ).toBe(false);
    expect(
      allowed(await previews.viewer(a.lease.fence, "pv:r_other:implement:1:g1e1:3000", NODE.vik)),
    ).toBe(false);
    expect((await previews.close(a.lease.fence, previewId, "The app died.")).ok).toBe(true);
    expect(allowed(await previews.viewer(a.lease.fence, previewId, NODE.vik))).toBe(false);
  });

  it("refuses everyone once the lease has ended, and another worker asking under it", async () => {
    const { c, alice, a, previews, previewId } = await team();
    const bob = c.worker("bob-mbp");
    await bob.hello();
    expect((await previews.open(a.lease.fence)).ok).toBe(true);
    expect(await previewsOf(bob).viewer(a.lease.fence, previewId, NODE.vik)).toMatchObject({
      ok: false,
      error: { code: "not_allowed" },
    });
    expect(allowed(await previews.viewer(a.lease.fence, previewId, NODE.vik))).toBe(true);
    c.git.push(a.access.git?.id ?? "", a.request.pushRef ?? "", sha(1));
    expect((await alice.report(a.lease.fence, alice.change(a.request, sha(1)))).ok).toBe(true);
    expect(await previews.viewer(a.lease.fence, previewId, NODE.vik)).toMatchObject({
      ok: false,
      error: { code: "stale_fence" },
    });
  });

  it("answers nobody in solo mode: its gate serves the owner on loopback and asks nothing", async () => {
    const { a, previews, previewId } = await running();
    expect((await previews.open(a.lease.fence)).ok).toBe(true);
    const answer = await previews.viewer(
      a.lease.fence,
      previewId,
      tailnet("owner@example.test", "1"),
    );
    expect(answer).toMatchObject({ ok: true, value: { allowed: false } });
  });
});

describe("ADR-0020 condition 3: nothing outlives the lease", () => {
  /** A team run with its preview open and a viewer the gate would admit. */
  async function served() {
    const s = await team();
    expect((await s.previews.open(s.a.lease.fence)).ok).toBe(true);
    const admitted = async () => {
      const r = await s.previews.viewer(s.a.lease.fence, s.previewId, NODE.vik);
      return r.ok ? r.value.allowed : r.error.code;
    };
    expect(await admitted()).toBe(true);
    return { ...s, admitted };
  }
  const onceWith = (s: { previewId: string }, reason: string) => [
    expect.objectContaining({ previewId: s.previewId, reason }),
  ];

  it("a report closes it, in the transaction that records the report", async () => {
    const s = await served();
    const { c, alice, a } = s;
    c.git.push(a.access.git?.id ?? "", a.request.pushRef ?? "", sha(1));
    expect((await alice.report(a.lease.fence, alice.change(a.request, sha(1)))).ok).toBe(true);
    expect(await s.closed()).toEqual(onceWith(s, "attempt_ended"));
    expect((await recordedBy(c, `outcome:${a.lease.leaseId}`)).slice(0, 2)).toEqual([
      "lease.released",
      "preview.closed",
    ]);
    expect(await s.admitted()).toBe("stale_fence");
    expect(await s.listed()).toEqual([]);
    // The same report again, and a sweep, close nothing twice.
    expect((await alice.report(a.lease.fence, alice.change(a.request, sha(1)))).ok).toBe(true);
    await c.sweep();
    expect(await s.closed()).toHaveLength(1);
    expect((await c.t.checkLog()).matches).toBe(true);
  });

  it("a release closes it, in the transaction that records the hand-back", async () => {
    const s = await served();
    const { c, alice, a } = s;
    expect((await alice.release(a.lease.fence)).ok).toBe(true);
    expect(await s.closed()).toEqual(onceWith(s, "attempt_ended"));
    expect(await recordedBy(c, `release:${a.lease.leaseId}`)).toEqual([
      "lease.released",
      "preview.closed",
    ]);
    expect(await s.admitted()).toBe("stale_fence");
    expect(await s.listed()).toEqual([]);
    // The attempt's next lease starts with no preview; it opens its own, under its own id.
    const again = await alice.assigned("a-2");
    expect((await c.t.view(s.runId)).previews).toBeUndefined();
    expect(await s.previews.open(again.lease.fence)).toEqual({
      ok: true,
      value: { previewId: `pv:${again.lease.leaseId}:3000` },
    });
    expect(await s.closed()).toHaveLength(1);
  });

  it("an expiry closes it as lease_lost, and a reclaim doesn't close it again", async () => {
    const s = await served();
    const { c, alice, a } = s;
    c.clock.now += 7_000;
    // The lease ran out: nobody is admitted, before the sweep has recorded anything.
    expect(await s.admitted()).toBe("stale_fence");
    await c.sweep();
    expect(await s.closed()).toEqual(onceWith(s, "lease_lost"));
    const types = await recordedBy(c, `stall:${a.lease.leaseId}`);
    expect(types.indexOf("preview.closed")).toBe(types.indexOf("lease.expired") + 1);
    expect(await s.listed()).toEqual([]);
    const again = await alice.assigned("a-2");
    expect(again.lease.leaseId).not.toBe(a.lease.leaseId);
    await c.sweep();
    expect(await s.closed()).toHaveLength(1);
    // The old lease's worker can neither open nor close anything any more.
    expect(await s.previews.open(a.lease.fence, 3001)).toMatchObject({
      ok: false,
      error: { code: "stale_fence" },
    });
    expect(await s.previews.close(a.lease.fence, s.previewId)).toMatchObject({
      ok: false,
      error: { code: "stale_fence" },
    });
    expect((await c.t.checkLog()).matches).toBe(true);
  });

  it("a cancel closes it as canceled, in the transaction that cancels the run", async () => {
    const s = await served();
    const { c, alice, a, runId } = s;
    expect(
      (
        await c.t.coordinator.act(runId, { kind: "cancel" }, PRIYA, "stop", {
          channel: "web",
          authenticatedBy: { kind: "github", login: "priya", id: 2 },
        })
      ).ok,
    ).toBe(true);
    expect(await s.closed()).toEqual(onceWith(s, "canceled"));
    const types = await recordedBy(c, `act:${runId}:stop`);
    expect(types.indexOf("preview.closed")).toBe(types.indexOf("lease.released") + 1);
    expect(types.indexOf("preview.closed")).toBeLessThan(types.lastIndexOf("run.status_changed"));
    // The lease's row is still live until the worker's next renewal, but nobody is admitted.
    expect(await s.admitted()).toBe("stale_fence");
    expect(await s.listed()).toEqual([]);
    expect(await alice.renew(a.lease.fence)).toMatchObject({
      ok: false,
      error: { code: "stale_fence", reason: "canceled" },
    });
    await c.sweep();
    expect(await s.closed()).toHaveLength(1);
    expect((await c.t.checkLog()).matches).toBe(true);
  });

  it("a preview its worker closed is not closed again when the lease ends", async () => {
    const s = await served();
    const { c, alice, a } = s;
    expect((await s.previews.close(a.lease.fence, s.previewId, "The app died.")).ok).toBe(true);
    c.git.push(a.access.git?.id ?? "", a.request.pushRef ?? "", sha(1));
    expect((await alice.report(a.lease.fence, alice.change(a.request, sha(1)))).ok).toBe(true);
    expect((await s.closed()).map((p) => p.reason)).toEqual(["failed"]);
    expect((await c.t.view(s.runId)).failedPreviews).toBeUndefined();
  });

  it("across a coordinator restart: a lease that survives keeps its preview, one that ran out is closed once", async () => {
    const s = await served();
    const { c, alice, a } = s;
    // A restart inside the lease: the preview is still open, and still answers its viewers.
    await c.restart();
    await alice.hello();
    expect(await s.closed()).toEqual([]);
    expect(await s.listed()).toHaveLength(1);
    expect(await s.admitted()).toBe(true);
    // The worker's report of it, retried after the restart, is the same preview.
    expect(await s.previews.open(a.lease.fence)).toEqual({
      ok: true,
      value: { previewId: s.previewId },
    });
    expect(await s.opened()).toHaveLength(1);
    // The coordinator is down past the lease: its startup sweep closes the preview, once.
    c.clock.now += 7_000;
    await c.restart();
    await alice.hello();
    expect(await s.closed()).toEqual(onceWith(s, "lease_lost"));
    expect(await s.listed()).toEqual([]);
    expect(await s.admitted()).toBe("stale_fence");
    await c.restart();
    await c.sweep();
    expect(await s.closed()).toHaveLength(1);
    expect((await c.t.checkLog()).matches).toBe(true);
  });

  it("across a restart after a cancel: closed once, by the cancel", async () => {
    const s = await served();
    const { c, runId } = s;
    expect((await c.t.act(runId, { kind: "cancel" }, PRIYA)).ok).toBe(false);
    expect(
      (
        await c.t.coordinator.act(runId, { kind: "cancel" }, PRIYA, "stop", {
          channel: "web",
          authenticatedBy: { kind: "github", login: "priya", id: 2 },
        })
      ).ok,
    ).toBe(true);
    await c.restart();
    expect(await s.closed()).toEqual(onceWith(s, "canceled"));
    expect(await s.admitted()).toBe("stale_fence");
  });
});

describe("a fanout's branches each serve their own preview", () => {
  const flow: FactoryDocument = {
    file: ".factory/workflows/fanout.yaml",
    data: {
      apiVersion: "factory/v1beta1",
      kind: "WorkflowTemplate",
      metadata: { name: "acme.fanout", version: 1 },
      spec: {
        artifacts: { change: { type: "git/change" } },
        stages: [
          {
            id: "generate",
            kind: "fanout",
            width: 2,
            stage: {
              kind: "agent",
              agent: "implementer",
              permissions: "workspace_write",
              outputs: ["change"],
            },
            select: { strategy: "best_by", by: "-diff.lines" },
          },
        ],
      },
    },
  };

  it("under its branch's lease, closed with that lease alone, and all of them at a cancel", async () => {
    const compiled = await compileFactory([factoryYaml(), runnerYaml, flow], { loadAgent });
    if (!compiled.ok) throw new Error(JSON.stringify(compiled.error));
    const c = await coordinatorFor({
      factory: compiled.value,
      workflow: "acme.fanout",
      ttlMs: 6_000,
    });
    const alice = c.worker("alice-mbp");
    const bob = c.worker("bob-mbp");
    await alice.hello();
    await bob.hello();
    const runId = await c.submit();
    await c.t.drain();
    const a = await alice.assigned("a-1");
    const b = await bob.assigned("b-1");
    const ida = `pv:${a.lease.leaseId}:3000`;
    const idb = `pv:${b.lease.leaseId}:3000`;
    expect(await previewsOf(alice).open(a.lease.fence)).toEqual({
      ok: true,
      value: { previewId: ida },
    });
    expect(await previewsOf(bob).open(b.lease.fence, 3000, "http://127.0.0.1:7401")).toEqual({
      ok: true,
      value: { previewId: idb },
    });
    // A branch's worker can't open or close a sibling's.
    expect(await previewsOf(alice).close(a.lease.fence, idb)).toMatchObject({
      ok: false,
      error: { code: "invalid_report" },
    });
    const opened = payloads<Opened & { stage: unknown }>(await c.t.events(runId), "preview.opened");
    expect(opened.map((p) => [p.previewId, p.stage, p.node])).toEqual([
      [ida, { id: "generate", attempt: 1, branch: "b1" }, "alice-mbp"],
      [idb, { id: "generate", attempt: 1, branch: "b2" }, "bob-mbp"],
    ]);
    // Alice's branch reports: only her preview closes.
    c.git.push(a.access.git?.id ?? "", a.request.pushRef ?? "", sha(1));
    expect((await alice.report(a.lease.fence, alice.change(a.request, sha(1)))).ok).toBe(true);
    const closed = async () => payloads<Closed>(await c.t.events(runId), "preview.closed");
    expect((await closed()).map((p) => [p.previewId, p.reason])).toEqual([[ida, "attempt_ended"]]);
    // The run is canceled: Bob's goes with it.
    expect((await c.t.act(runId, { kind: "cancel" }, requester)).ok).toBe(true);
    expect((await closed()).map((p) => [p.previewId, p.reason])).toEqual([
      [ida, "attempt_ended"],
      [idb, "canceled"],
    ]);
    expect((await c.t.view(runId)).previews).toBeUndefined();
    expect((await c.t.checkLog()).matches).toBe(true);
  });
});
