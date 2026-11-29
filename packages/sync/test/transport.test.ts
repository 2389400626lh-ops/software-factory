// The two transports of Wave 1 (ADR-0013): HTTP over a 0600 Unix socket, and HTTP through
// factory-net. There is no tailnet here: factory-net is a small stand-in that does what the real
// one does for these calls (expose a private socket, proxy to it, overwrite the caller's
// address), answering `/status` and `/whois` from the Go tests' golden files.
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer, request as httpRequest, type Server } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { engine } from "@agentrail/core";
import { createNetClient, REMOTE_ADDR_HEADER, type WhoIs } from "@agentrail/net";
import { openSqlite } from "@agentrail/store";
import type { DirectoryView } from "@agentrail/workflow";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  type InboundPeerRequest,
  memoryNodeKeys,
  NODE_HEADER,
  okResponse,
  type PeerResponse,
  peerTransport,
  replicaLog,
  replicator,
  SYNC_ROUTES,
  type SyncErrorBody,
  sameRef,
  sourceLog,
  syncError,
  syncPeerHandler,
  syncRoutes,
  type TransportCaller,
  tailnetAuthenticator,
  tailnetListener,
  tailnetTransport,
  unixListener,
  unixTransport,
} from "../src/index.ts";
import { add, body, inWorld, notes, sqliteOpen, until } from "./support.ts";

const TIMEOUT = 30_000;
const testdata = fileURLToPath(
  new URL("../../../go/factory-net/internal/api/testdata/", import.meta.url),
);
const golden = (name: string) => readFileSync(join(testdata, name), "utf8");

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "sfs-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

type Seen = { caller: TransportCaller; request: InboundPeerRequest };

describe("the unix transport", () => {
  it(
    "listens on a socket only its owner can connect to, replaces a stale one, and removes it when it stops",
    async () => {
      const socketPath = join(dir, "sync.sock");
      writeFileSync(socketPath, "a stale socket from a crashed process");
      const seen: Seen[] = [];
      const stop = new AbortController();
      const up = await unixListener({ socketPath }).listen(async (caller, request) => {
        seen.push({ caller, request });
        return okResponse({ heard: new TextDecoder().decode(request.body) });
      }, stop.signal);
      expect(up.address).toEqual({ transport: "unix", socketPath });
      const mode = statSync(socketPath);
      expect(mode.isSocket()).toBe(true);
      expect(mode.mode & 0o777).toBe(0o600);
      // Nothing is left of the directory it was bound in.
      expect(readdirSync(dir)).toEqual(["sync.sock"]);

      const transport = unixTransport({ node: "laptop" });
      const answer = await transport.request(up.address, {
        method: "POST",
        path: "/sync/v1/hello?x=1",
        // A caller can't declare another node id past its own transport.
        headers: { "content-type": "application/json", [NODE_HEADER]: "mini" },
        body: new TextEncoder().encode("hi"),
      });
      expect(answer.ok && answer.value.status).toBe(200);
      expect(answer.ok && body<{ value: unknown }>(answer.value).value).toEqual({ heard: "hi" });
      expect(seen[0]?.caller).toEqual({
        transport: "unix",
        declaredNode: "laptop",
        uid: process.getuid?.(),
      });
      expect(seen[0]?.request).toMatchObject({
        method: "POST",
        path: "/sync/v1/hello?x=1",
        headers: { "content-type": "application/json" },
      });

      stop.abort();
      await up.closed;
      expect(() => statSync(socketPath)).toThrow();
      const gone = await transport.request(up.address, { method: "GET", path: "/sync/v1/log" });
      expect(!gone.ok && gone.error.code).toBe("unreachable");
    },
    TIMEOUT,
  );

  it(
    "reports a timeout, an abort and a broken answer as values, and never reaches another kind of address",
    async () => {
      const socketPath = join(dir, "sync.sock");
      const stop = new AbortController();
      const signals: AbortSignal[] = [];
      const up = await unixListener({ socketPath }).listen((_caller, request) => {
        signals.push(request.signal);
        // A long-poll with nothing to say.
        return new Promise<PeerResponse>((resolve) =>
          request.signal.addEventListener("abort", () => resolve(okResponse(null))),
        );
      }, stop.signal);
      const transport = unixTransport({ node: "laptop", timeoutMs: 60_000 });

      const slow = await transport.request(up.address, {
        method: "GET",
        path: SYNC_ROUTES.log,
        timeoutMs: 60,
      });
      expect(!slow.ok && slow.error.code).toBe("timeout");

      const abort = new AbortController();
      const pending = transport.request(up.address, {
        method: "GET",
        path: `${SYNC_ROUTES.log}?waitMs=30000`,
        signal: abort.signal,
      });
      await until(() => signals.length === 2, "the listener to hold the long-poll");
      abort.abort();
      const aborted = await pending;
      expect(!aborted.ok && aborted.error.code).toBe("aborted");
      // The listener's handler learns that its caller went away.
      await until(() => signals[1]?.aborted === true, "the handler's signal to abort");

      const already = await transport.request(up.address, {
        method: "GET",
        path: SYNC_ROUTES.log,
        signal: AbortSignal.abort(),
      });
      expect(!already.ok && already.error.code).toBe("aborted");
      expect(signals.length).toBe(2);

      const tailnet = await transport.request(
        { transport: "tailnet", host: "mini" },
        { method: "GET", path: SYNC_ROUTES.log },
      );
      expect(!tailnet.ok && tailnet.error.code).toBe("unreachable");
      const none = await peerTransport({ unix: transport }).request(
        { transport: "tailnet", host: "mini" },
        { method: "GET", path: SYNC_ROUTES.log },
      );
      expect(!none.ok && none.error.message).toContain("no tailnet transport");
      const routed = await peerTransport({ unix: transport }).request(up.address, {
        method: "GET",
        path: SYNC_ROUTES.log,
        timeoutMs: 40,
      });
      expect(!routed.ok && routed.error.code).toBe("timeout");
      stop.abort();
      await up.closed;
    },
    TIMEOUT,
  );

  it(
    "a replicator that stops mid long-poll cancels its HTTP request",
    () =>
      inWorld(async (w) => {
        await w.coordinator.handle(add("k1", "hello"));
        // A long-poll far longer than the test: only a cancelled request ends it in time.
        const run = w.replicate({ waitMs: 25_000 });
        await until(w.caughtUp, "the copy");
        const held = () => w.served.find((r) => r.path.includes("waitMs=25000"));
        await until(() => held() !== undefined, "the long-poll to be held");
        expect(held()?.aborted()).toBe(false);
        const started = Date.now();
        await run.stop();
        expect(Date.now() - started).toBeLessThan(5000);
        await until(() => held()?.aborted() === true, "the coordinator to see the request end");
      }),
    TIMEOUT,
  );
});

// ─── A stand-in for factory-net ──────────────────────────────────────────────────────────────────

/**
 * What factory-net does for the sync transport, on a Unix socket: `/expose` records a private
 * target, `/proxy/http/<host>:<port>/<path>` forwards to it with `Factory-Net-Remote-Addr`
 * overwritten by the caller's tailnet address, and ending a proxied call ends its upstream one.
 */
function fakeFactoryNet(socketPath: string, callerAddr: () => string) {
  const exposed = new Map<number, string>();
  const proxied: { path: string; ended: boolean; headers: Record<string, unknown> }[] = [];
  const whois = new Map<string, string>();
  const server: Server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const url = req.url ?? "";
      const json = (status: number, text: string) => {
        res.writeHead(status, { "content-type": "application/json" });
        res.end(text);
      };
      if (url === "/status") return json(200, golden("status-running.json"));
      if (url.startsWith("/whois?addr=")) {
        const who = whois.get(decodeURIComponent(url.slice("/whois?addr=".length)));
        return who ? json(200, who) : json(404, golden("error-not-found.json"));
      }
      if (url === "/expose" && req.method === "POST") {
        const { port, target, private: isPrivate } = JSON.parse(Buffer.concat(chunks).toString());
        if (!isPrivate || !String(target).startsWith("unix:/")) return json(400, "{}");
        // As the real one requires of a private target: 0600 in a 0700 directory.
        const path = String(target).slice("unix:".length);
        if ((statSync(path).mode & 0o777) !== 0o600) return json(400, "{}");
        if ((statSync(dirname(path)).mode & 0o777) !== 0o700) return json(400, "{}");
        exposed.set(port, path);
        return json(200, JSON.stringify({ port, target, tls: "none" }));
      }
      if (url.startsWith("/expose/") && req.method === "DELETE") {
        exposed.delete(Number(url.slice("/expose/".length)));
        res.writeHead(204);
        return res.end();
      }
      const proxy = /^\/proxy\/http\/[^/:]+:(\d+)(\/.*)$/.exec(url);
      const target = proxy && exposed.get(Number(proxy[1]));
      if (!proxy || !target) {
        res.writeHead(502, {
          "content-type": "application/json",
          "factory-net-error": "dial_failed",
        });
        return res.end(JSON.stringify({ error: { code: "dial_failed", message: "no such peer" } }));
      }
      const record = { path: proxy[2] ?? "", ended: false, headers: { ...req.headers } };
      proxied.push(record);
      const upstream = httpRequest(
        {
          socketPath: target,
          method: req.method,
          path: proxy[2],
          // Whatever the caller sent under this name is replaced.
          headers: { ...req.headers, "factory-net-remote-addr": callerAddr() },
        },
        (answer) => {
          res.writeHead(answer.statusCode ?? 502, answer.headers);
          answer.pipe(res);
        },
      );
      upstream.on("error", () => res.destroy());
      res.on("close", () => {
        if (!res.writableFinished) {
          record.ended = true;
          upstream.destroy();
        }
      });
      upstream.end(Buffer.concat(chunks));
    });
  });
  return {
    exposed,
    proxied,
    whois,
    listen: () => new Promise<void>((resolve) => server.listen(socketPath, resolve)),
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
}

describe("the tailnet transport", () => {
  it(
    "replicates through factory-net: a private socket behind expose, WhoIs for the caller, and an aborted long-poll cancelled through NetClient.fetch",
    async () => {
      const ALICE = "100.64.0.1:51234";
      const factoryNet = fakeFactoryNet(join(dir, "factory-net.sock"), () => ALICE);
      await factoryNet.listen();
      const alice = JSON.parse(golden("whois-user.json")) as WhoIs & { user: { id: string } };
      factoryNet.whois.set(ALICE, JSON.stringify(alice));
      const net = createNetClient({ socketPath: join(dir, "factory-net.sock") });

      // The coordinator: an engine, the routes, and the tailnet listener.
      const time = { now: 100 };
      const store = await openSqlite(sqliteOpen, ":memory:");
      const coordinator = engine(store, "writer", notes, () => time.now, {
        identity: { coordinator: "worker-1", key: "test-key-worker-1" },
      });
      await coordinator.handle(add("k1", "over the tailnet"));
      const maintainers = new Set([alice.user.id]);
      const directory = {
        mode: "team",
        resolve: (identity: { id?: string; login: string }) => ({
          kind: "user",
          id: identity.id ?? identity.login,
        }),
        can: (principal: { id: string }, action: string) =>
          action === "read_restricted" && maintainers.has(principal.id),
      } as unknown as DirectoryView;
      const signals: { path: string; signal: AbortSignal }[] = [];
      const authenticator = tailnetAuthenticator({
        whois: net.whois,
        directory: () => directory,
        keys: memoryNodeKeys(),
      });
      const serve = syncPeerHandler({
        routes: [syncRoutes({ log: sourceLog(coordinator, "worker-1"), clock: () => time.now })],
      });
      const stop = new AbortController();
      const up = await tailnetListener({ net, stateDir: dir, port: 7443, authenticator }).listen(
        (peer, request) => {
          signals.push({ path: request.path, signal: request.signal });
          return serve(peer, request);
        },
        stop.signal,
      );
      // The address peers call: this node's tailnet host name, from /status.
      expect(up.address).toEqual({ transport: "tailnet", host: "worker-1", port: 7443 });
      // The listener is a 0600 socket in a 0700 directory that only factory-net is told of.
      const target = factoryNet.exposed.get(7443);
      if (!target) throw new Error("the sync listener wasn't exposed");
      expect(statSync(target).mode & 0o777).toBe(0o600);
      expect(statSync(dirname(target)).mode & 0o777).toBe(0o700);

      // The replica on Alice's laptop.
      const replicaStore = await openSqlite(sqliteOpen, ":memory:");
      const log = await replicaLog({
        store: {
          open: async () => ({
            core: engine(replicaStore, "alice-laptop", notes, () => time.now, { role: "replica" }),
            close: async () => {},
          }),
          destroy: async () => {},
        },
        exportDir: join(dir, "exports"),
      });
      const transport = tailnetTransport({ net, node: "alice-laptop" });
      const run = replicator(
        { log, transport, coordinator: up.address, roles: ["replica"] },
        { clock: () => time.now, waitMs: 25_000, backoffMs: { first: 5, most: 20 } },
      );
      const halt = new AbortController();
      const done = run.run(halt.signal);
      await until(async () => sameRef(await log.last(), await coordinator.head()), "the copy");
      await until(() => run.status().state === "tailing", "tailing");
      expect(await log.core().history()).toEqual(await coordinator.history());
      expect(run.status().coordinator).toBe("worker-1");
      // Every call went through /proxy, to the port the address names.
      expect(factoryNet.proxied[0]?.path).toBe(SYNC_ROUTES.hello);
      expect(factoryNet.proxied[0]?.headers[NODE_HEADER]).toBe("alice-laptop");

      // The long-poll is held at the coordinator. Stopping the replica cancels it end to end:
      // NetClient.fetch closes its request, factory-net its proxied call, and the handler's
      // signal aborts.
      const held = () => signals.find((s) => s.path.includes("waitMs=25000"));
      await until(() => held() !== undefined, "the long-poll to be held");
      const started = Date.now();
      halt.abort();
      await done;
      expect(Date.now() - started).toBeLessThan(5000);
      await until(() => held()?.signal.aborted === true, "the coordinator to see the call end");
      expect(factoryNet.proxied.find((p) => p.path.includes("waitMs=25000"))?.ended).toBe(true);

      // A long-poll outlives the client's 10 s default only because it asks for longer.
      const quick = createNetClient({ socketPath: join(dir, "factory-net.sock"), timeoutMs: 40 });
      const head = await coordinator.head();
      const poll = `${SYNC_ROUTES.log}?after=${encodeURIComponent(`writer:${head?.seq}`)}&chain=${encodeURIComponent(head?.chain ?? "")}&waitMs=300`;
      const impatient = await tailnetTransport({ net: quick, node: "alice-laptop" }).request(
        up.address,
        { method: "GET", path: poll },
      );
      expect(!impatient.ok && impatient.error.code).toBe("timeout");
      const patient = await tailnetTransport({ net: quick, node: "alice-laptop" }).request(
        up.address,
        { method: "GET", path: poll, timeoutMs: 5000 },
      );
      expect(patient.ok && patient.value.status).toBe(200);

      // Identity is the transport's: another declared id, a forged address header and a demoted
      // owner are all refused.
      const call = (node: string, headers: Record<string, string> = {}) =>
        tailnetTransport({ net, node }).request(up.address, {
          method: "GET",
          path: SYNC_ROUTES.log,
          headers,
        });
      const wrongName = await call("worker-1");
      expect(wrongName.ok && wrongName.value.status).toBe(403);
      const forged = await call("alice-laptop", { "factory-net-remote-addr": "100.64.0.3:1" });
      expect(forged.ok && forged.value.status).toBe(200);
      maintainers.clear();
      const demoted = await call("alice-laptop");
      expect(demoted.ok && demoted.value.status).toBe(403);
      expect(demoted.ok && body<SyncErrorBody>(demoted.value).error.code).toBe("forbidden");

      // An address with no listener behind it is unreachable, as a policy drop would be.
      const nowhere = await transport.request(
        { transport: "tailnet", host: "worker-9", port: 7000 },
        { method: "GET", path: SYNC_ROUTES.log },
      );
      expect(!nowhere.ok && nowhere.error.code).toBe("unreachable");

      stop.abort();
      await up.closed;
      expect(factoryNet.exposed.has(7443)).toBe(false);
      expect(() => statSync(target)).toThrow();
      await log.close();
      await replicaStore.close();
      await store.close();
      await factoryNet.close();
    },
    TIMEOUT,
  );

  it("refuses unknown peers and wrong roles from headers alone", async () => {
    let socketPath = "";
    const net = {
      async expose({ port, target }: { port: number; target: string }) {
        socketPath = target.slice("unix:".length);
        return { ok: true, value: { port, target, tls: "none" } } as const;
      },
      unexpose: async () => ({ ok: true, value: undefined }) as const,
      status: async () =>
        ({
          ok: true,
          value: JSON.parse(golden("status-running.json")),
        }) as const,
    };
    const seen: string[] = [];
    const worker: WhoIs = JSON.parse(golden("whois-tagged.json"));
    const authenticator = tailnetAuthenticator({
      whois: async (addr) => {
        seen.push(addr);
        return addr === "100.64.0.2:1234"
          ? { ok: true, value: worker }
          : { ok: false, error: { code: "not_found", message: "unknown peer" } };
      },
      directory: () => {
        throw Error("unknown peer has no directory entry");
      },
      keys: memoryNodeKeys(),
    });
    const stop = new AbortController();
    const listening = await tailnetListener({
      net,
      stateDir: dir,
      port: 7443,
      authenticator,
    }).listen(async () => {
      throw Error("the handler must not receive unauthorized data");
    }, stop.signal);
    try {
      const status = (addr: string, expectContinue: boolean) =>
        new Promise<number | undefined>((resolve, reject) => {
          const request = httpRequest(
            {
              socketPath,
              method: "GET",
              path: SYNC_ROUTES.log,
              headers: {
                "content-length": "10",
                [REMOTE_ADDR_HEADER]: addr,
                [NODE_HEADER]: worker.node.hostName,
                ...(expectContinue ? { expect: "100-continue" } : {}),
              },
            },
            (response) => {
              response.resume();
              response.once("end", () => resolve(response.statusCode));
            },
          );
          request.once("error", reject);
          request.once("continue", () =>
            request.destroy(Error("server accepted an unauthorized body")),
          );
          request.setTimeout(1000, () => request.destroy(Error("server waited for the body")));
          request.flushHeaders();
        });
      expect(await status("100.64.0.1:1234", false)).toBe(401);
      expect(await status("100.64.0.2:1234", true)).toBe(403);
      expect(seen).toEqual(["100.64.0.1:1234", "100.64.0.2:1234"]);
    } finally {
      stop.abort();
      await listening.closed;
    }
  });

  it("fails to listen, cleanly, when factory-net refuses the exposure or isn't on the tailnet", async () => {
    const refusing = {
      expose: async () =>
        ({ ok: false, error: { code: "conflict", message: "port in use" } }) as const,
      unexpose: async () => ({ ok: true, value: undefined }) as const,
      status: async () => ({ ok: false, error: { code: "unreachable", message: "down" } }) as const,
    };
    const handle = async () => okResponse(null);
    const authenticator = {
      async authenticate() {
        return { ok: false, error: syncError("forbidden", "denied") } as const;
      },
    };
    await expect(
      tailnetListener({ net: refusing, stateDir: dir, port: 7443, authenticator }).listen(
        handle,
        new AbortController().signal,
      ),
    ).rejects.toThrow(/refused to expose/);
    const offline = {
      ...refusing,
      expose: async () =>
        ({ ok: true, value: { port: 7443, target: "unix:/x", tls: "none" } }) as const,
    };
    await expect(
      tailnetListener({ net: offline, stateDir: dir, port: 7443, authenticator }).listen(
        handle,
        new AbortController().signal,
      ),
    ).rejects.toThrow(/isn't on the tailnet/);
    // No private socket is left behind either time.
    expect(readdirSync(dir)).toEqual([]);
  });
});
