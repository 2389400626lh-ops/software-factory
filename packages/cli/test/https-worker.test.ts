import { execFile, execFileSync } from "node:child_process";
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { createServer as createTlsServer } from "node:https";
import { join } from "node:path";
import { connect } from "node:tls";
import { fileURLToPath } from "node:url";
import { relayGitRemote } from "@agentrail/net";
import { deviceFingerprint, deviceKey, relayExporter, signRelayRequest } from "@agentrail/sync";
import { expect, it } from "vitest";
import { superviseGitProxy } from "../src/up-git-proxy.ts";
import {
  httpsWorkerTokenReady,
  listenHttpsWorkerCoordinator,
  openHttpsWorkerPlane,
  startHttpsLeaseRelay,
} from "../src/up-https-relay.ts";

it("streams through the standalone HTTPS worker and cuts both ends on revocation", async () => {
  const dir = await mkdtemp("/tmp/sf-p3-22-");
  const binary = join(dir, "factory-net");
  const stop = new AbortController();
  const cleanups: Array<() => Promise<unknown>> = [];
  try {
    execFileSync("go", ["build", "-o", binary, "./cmd/factory-net"], {
      cwd: fileURLToPath(new URL("../../../go/factory-net/", import.meta.url)),
    });
    const identity = await deviceKey(dir);
    const key = deviceFingerprint(identity);
    const certFile = join(dir, "server.crt"),
      keyFile = join(dir, "server.key");
    execFileSync(
      "openssl",
      [
        "req",
        "-x509",
        "-newkey",
        "rsa:2048",
        "-nodes",
        "-days",
        "1",
        "-subj",
        "/CN=localhost",
        "-addext",
        "subjectAltName=IP:127.0.0.1,DNS:localhost",
        "-keyout",
        keyFile,
        "-out",
        certFile,
      ],
      { stdio: "ignore" },
    );
    let closed!: () => void;
    const canceled = new Promise<void>((r) => {
      closed = r;
    });
    const packChunk = Buffer.alloc(64 * 1024, 0x40);
    const packChunks = 4112; // 257 MiB, beyond the sync blob response ceiling.
    let pauseGit = false;
    const env = {
      PATH: process.env.PATH,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_TERMINAL_PROMPT: "0",
    };
    const bare = join(dir, "owner", "push.git");
    await mkdir(join(dir, "owner"));
    execFileSync("git", ["init", "-q", "--bare", bare], { env });
    execFileSync("git", ["-C", bare, "config", "http.receivepack", "true"], { env });
    const checkout = join(dir, "checkout");
    execFileSync("git", ["init", "-q", checkout], { env });
    execFileSync(
      "git",
      [
        "-C",
        checkout,
        "-c",
        "user.name=Worker",
        "-c",
        "user.email=worker@example.test",
        "commit",
        "--allow-empty",
        "-qm",
        "test change",
      ],
      { env },
    );
    const model = createServer(async (req, res) => {
      if (req.url?.startsWith("/owner/push.git/")) {
        const url = new URL(req.url, "http://localhost");
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        const cgi = execFileSync("git", ["http-backend"], {
          env: {
            ...env,
            GIT_PROJECT_ROOT: dir,
            GIT_HTTP_EXPORT_ALL: "1",
            PATH_INFO: url.pathname,
            QUERY_STRING: url.search.slice(1),
            REQUEST_METHOD: req.method,
            CONTENT_TYPE: req.headers["content-type"],
          },
          input: Buffer.concat(chunks),
        });
        const end = cgi.indexOf("\r\n\r\n");
        const media = /^Content-Type: ([^\r\n]+)/im.exec(cgi.subarray(0, end).toString())?.[1];
        if (!media) {
          res.writeHead(500).end();
          return;
        }
        res.writeHead(200, { "content-type": media }).end(cgi.subarray(end + 4));
        return;
      }
      if (req.headers["x-device-signature"] || req.headers.cookie) {
        res.writeHead(500).end();
        return;
      }
      if (req.url === "/anthropic/v1/probe") {
        res.writeHead(204).end();
        return;
      }
      if (req.url === "/owner/repo.git/git-upload-pack") {
        req.resume();
        res.writeHead(200, { "content-type": "application/x-git-upload-pack-result" });
        if (pauseGit) {
          res.write(packChunk);
          return;
        }
        void (async () => {
          for (let i = 0; i < packChunks; i++) {
            if (res.destroyed) return;
            if (!res.write(packChunk)) await once(res, "drain");
          }
          res.end();
        })().catch(() => {});
        return;
      }
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write("data: hello\n\n");
      res.once("close", closed);
    });
    async function listen(server: typeof model) {
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      const addr = server.address();
      if (!addr || typeof addr === "string") throw Error("missing port");
      return addr.port;
    }
    const modelPort = await listen(model);
    cleanups.push(
      () =>
        new Promise<void>((r) => {
          model.close(() => r());
          model.closeAllConnections();
        }),
    );
    const ca = await readFile(certFile);
    const gateway = createTlsServer({ key: await readFile(keyFile), cert: ca }, (_req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write("data: gateway\n\n");
    });
    const gatewayPort = await listen(gateway);
    cleanups.push(
      () =>
        new Promise<void>((r) => {
          gateway.close(() => r());
          gateway.closeAllConnections();
        }),
    );
    const reserved = createServer();
    const port = await listen(reserved);
    await new Promise<void>((r) => reserved.close(() => r()));
    const origin = `https://127.0.0.1:${port}`;
    const git = await superviseGitProxy({ binary });
    if (!git.ok) throw Error(git.error.message);
    cleanups.push(git.value.close);
    let active = true;
    const authority = new AbortController();
    const plane = await openHttpsWorkerPlane({
      authority: authority.signal,
      socketPath: git.value.socketPath,
      stateDir: dir,
      request: {
        port,
        https: { origin, bindIp: "127.0.0.1", certFile, keyFile },
        mcp: { serverName: "localhost", port: gatewayPort, caPem: ca.toString() },
        modelTarget: `http://127.0.0.1:${modelPort}`,
      },
      grantCap: async () => undefined,
      nodeForKey: async () => "laptop",
      directory: {
        grant: async (d) =>
          active && d.node === "laptop" && d.key === key ? { role: "worker" } : undefined,
      },
      service: {} as Parameters<typeof openHttpsWorkerPlane>[0]["service"],
    });
    cleanups.push(plane.close);
    const coordinator = await listenHttpsWorkerCoordinator({
      plane,
      tls: { host: "127.0.0.1", port: 0, cert: ca, key: await readFile(keyFile) },
      directory: { grant: async () => undefined, join: async () => {}, retire: async () => {} },
      replicaRoutes: [],
      signal: stop.signal,
    });
    cleanups.push(() => coordinator.closed);
    expect(await httpsWorkerTokenReady(coordinator)).toBe(true);
    const gitSession = await git.value.proxy.open({
      runId: "test-run",
      stage: { id: "implement", attempt: 1 },
      repo: "owner/repo",
      upstream: `http://127.0.0.1:${modelPort}/owner/repo.git`,
      pushRefs: [],
      reach: "loopback",
      expiresAt: Date.now() + 120000,
      credential: async () => ({
        ok: true,
        value: { token: "test-token-git", expiresAt: Date.now() + 180000 },
      }),
    });
    if (!gitSession.ok) throw new Error(gitSession.error.message);
    const grant = {
      gitSessionId: gitSession.value.id,
      mcpToken: "test-token-mcp",
      id: "dp:test",
      peerId: key,
      expiresAt: Date.now() + 60000,
      modelToken: "test-token-model",
    };
    expect(await plane.plane.installGrant(grant)).toMatchObject({ ok: true });
    // Exercise the verifier with bytes produced by the TypeScript signer on live Go TLS.
    const nonce = randomBytes(24).toString("base64url");
    async function probe(
      opts: {
        key?: typeof identity;
        exporter?: Buffer;
        nonce?: string;
        age?: number;
        header?: string;
        host?: string;
        sni?: string;
      } = {},
    ) {
      const socket = connect({
        host: "127.0.0.1",
        port,
        ca,
        ...(opts.sni && { servername: opts.sni }),
        minVersion: "TLSv1.3",
      });
      try {
        await once(socket, "secureConnect");
        const path = "/model/anthropic/v1/probe";
        const headers = signRelayRequest(
          { origin, method: "POST", path, headers: { "x-api-key": grant.modelToken } },
          opts.key ?? identity,
          "laptop",
          grant.id,
          opts.exporter ?? relayExporter(socket),
          Date.now() + (opts.age ?? 0),
          opts.nonce,
        );
        const fields = Object.entries(headers)
          .map(([k, v]) => `${k}: ${v}`)
          .join("\r\n");
        const wire = `POST ${path} HTTP/1.1\r\nHost: ${opts.host ?? new URL(origin).host}\r\n${fields}\r\n${opts.header ?? ""}Connection: close\r\nContent-Length: 0\r\n\r\n`;
        socket.setTimeout(5000, () => socket.destroy(new Error("Admission timed out")));
        socket.write(wire);
        const chunks = [];
        for await (const chunk of socket) chunks.push(chunk);
        return Number(Buffer.concat(chunks).toString().split(" ")[1]);
      } finally {
        socket.destroy();
      }
    }
    expect(await probe({ nonce })).toBe(204);
    expect(await probe({ nonce })).toBe(403);
    expect(await probe({ exporter: Buffer.alloc(32) })).toBe(403);
    expect(await probe({ key: generateKeyPairSync("ed25519").privateKey })).toBe(403);
    expect(await probe({ age: -61000 })).toBe(403);
    expect(await probe({ header: "X-Api-Key: test-token-model\r\n" })).toBe(403);
    expect(await probe({ host: "unexpected.test" })).toBe(403);
    expect(await probe({ sni: "localhost" })).toBe(403);
    const launch = (grantId: string) =>
      startHttpsLeaseRelay({
        binary,
        expectedOrigin: origin,
        deviceKeyFile: join(dir, "device-key.pem"),
        caFile: certFile,
        node: "laptop",
        access: { origin, grantId },
        signal: stop.signal,
      });
    const relay = await launch(grant.id);
    cleanups.push(relay.close);
    const ref = "refs/heads/factory/test-run/implement";
    const writable = await git.value.proxy.open({
      runId: "test-run",
      stage: { id: "implement", attempt: 2 },
      repo: "owner/push",
      upstream: `http://127.0.0.1:${modelPort}/owner/push.git`,
      pushRefs: [ref],
      reach: "loopback",
      expiresAt: grant.expiresAt,
      credential: async () => ({
        ok: true,
        value: { token: "test-token-git", expiresAt: grant.expiresAt + 60000 },
      }),
    });
    if (!writable.ok) throw Error(writable.error.message);
    const pushGrant = {
      id: "dp:push",
      peerId: key,
      expiresAt: grant.expiresAt,
      gitSessionId: writable.value.id,
    };
    expect((await plane.plane.installGrant(pushGrant)).ok).toBe(true);
    const pushRelay = await launch(pushGrant.id);
    cleanups.push(pushRelay.close);
    const remote = relayGitRemote(writable.value.remoteUrl, pushRelay.loopback);
    // Git errors may echo scoped remote URLs. Only report the exit status in this fixture.
    await new Promise<void>((resolve, reject) =>
      execFile("git", ["-C", checkout, "push", "-q", remote, `HEAD:${ref}`], { env }, (err) =>
        err ? reject(Error(`Git push failed (${err.code})`)) : resolve(),
      ),
    );
    const actual = execFileSync("git", ["-C", bare, "rev-parse", ref], { env, encoding: "utf8" });
    expect(actual).toBe(
      execFileSync("git", ["-C", checkout, "rev-parse", "HEAD"], { env, encoding: "utf8" }),
    );
    expect(await git.value.proxy.pushes(writable.value.id)).toMatchObject({
      ok: true,
      value: [{ ref, accepted: true }],
    });
    const pack = (loopback: string) =>
      fetch(`${relayGitRemote(gitSession.value.remoteUrl, loopback)}/git-upload-pack`, {
        method: "POST",
        headers: { "content-type": "application/x-git-upload-pack-request" },
        body: "0000",
        signal: AbortSignal.timeout(30000),
      });
    const receive = await fetch(
      relayGitRemote(gitSession.value.remoteUrl, relay.loopback) +
        "/info/refs?service=git-receive-pack",
    );
    expect(receive.status).toBe(403);
    const result = await pack(relay.loopback);
    expect(result.status).toBe(200);
    if (!result.body) throw Error("missing pack");
    const reader = result.body.getReader();
    let length = 0;
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      length += value.length;
    }
    expect(length).toBe(packChunk.byteLength * packChunks);
    pauseGit = true;
    const gatewayStream = (loopback: string, token: string) =>
      fetch(`${loopback}/mcp`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}` },
        signal: AbortSignal.timeout(10000),
      });
    expect((await gatewayStream(relay.loopback, grant.modelToken)).status).toBe(403);
    const post = (token: string) =>
      fetch(`${relay.loopback}/model/anthropic/v1/messages`, {
        method: "POST",
        headers: { "x-api-key": token, cookie: "test-cookie", "x-device-signature": "forged" },
        signal: AbortSignal.timeout(5000),
      });
    expect((await post("test-token-wrong")).status).toBe(403);
    active = false;
    expect((await post(grant.modelToken)).status).toBe(403);
    active = true;
    const response = await post(grant.modelToken);
    expect(response.status).toBe(200);
    const stream = response.body?.getReader();
    if (!stream) throw new Error("missing SSE body");
    expect(new TextDecoder().decode((await stream.read()).value)).toContain("hello");
    async function admittedStreams(loopback: string) {
      const responses = await Promise.all([
        pack(loopback),
        gatewayStream(loopback, grant.mcpToken),
      ]);
      return Promise.all(
        responses.map(async (response) => {
          expect(response.status).toBe(200);
          const reader = response.body?.getReader();
          if (!reader) throw Error("missing stream");
          expect((await reader.read()).done).toBe(false);
          return reader;
        }),
      );
    }
    async function drained(reader: { read(): Promise<{ done: boolean }> }) {
      try {
        while (!(await reader.read()).done) {}
      } catch {
        /* A canceled proxy can reset the response socket. */
      }
    }
    const otherStreams = await admittedStreams(relay.loopback);
    expect((await plane.plane.revokeGrant(grant.id, grant.expiresAt)).ok).toBe(true);
    await canceled;
    await Promise.all([stream, ...otherStreams].map(drained));
    expect((await post(grant.modelToken)).status).toBe(403);
    expect((await plane.plane.installGrant(grant)).ok).toBe(false);
    const second = await launch("dp:expiring");
    cleanups.push(second.close);
    const expiring = {
      ...grant,
      id: "dp:expiring",
      expiresAt: Date.now() + 3000,
      maxExpiresAt: Date.now() + 30000,
    };
    expect((await plane.plane.installGrant(expiring)).ok).toBe(true);
    const expires = await admittedStreams(second.loopback);
    const sse = await fetch(`${second.loopback}/model/openai/v1/responses`, {
      method: "POST",
      headers: { authorization: `Bearer ${grant.modelToken}` },
      signal: AbortSignal.timeout(8000),
    });
    const sseReader = sse.body?.getReader();
    if (!sseReader) throw Error("missing SSE");
    expect((await sseReader.read()).done).toBe(false);
    await Promise.all([...expires, sseReader].map(drained));
    expect(Date.now()).toBeGreaterThanOrEqual(expiring.expiresAt);
    expect(
      (await plane.plane.installGrant({ ...expiring, expiresAt: expiring.maxExpiresAt })).ok,
    ).toBe(false);
    const last = { ...grant, id: "dp:last", expiresAt: Date.now() + 60000 };
    expect((await plane.plane.installGrant(last)).ok).toBe(true);
    const ownerRelay = await launch(last.id);
    cleanups.push(ownerRelay.close);
    const beforeLoss = await admittedStreams(ownerRelay.loopback);
    authority.abort();
    await Promise.all(beforeLoss.map(drained));
    expect(await httpsWorkerTokenReady(coordinator)).toBe(false);
  } finally {
    stop.abort();
    for (const fn of cleanups.reverse()) await fn();
    await rm(dir, { recursive: true, force: true });
  }
}, 120000);
