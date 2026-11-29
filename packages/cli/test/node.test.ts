import { execFileSync } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { request } from "node:https";
import { join } from "node:path";
import { engine } from "@agentrail/core";
import { directoryDomain } from "@agentrail/directory";
import { isWhoIs, REMOTE_ADDR_HEADER } from "@agentrail/net";
import { createApp, memorySource } from "@agentrail/server";
import { serveNode } from "@agentrail/server/serve-node";
import {
  DEVICE_ROUTES,
  deviceFingerprint,
  deviceKey,
  httpsListener,
  httpsTransport,
  okResponse,
  SYNC_LIMITS,
  signDeviceRequest,
  WORKER_ROUTES,
} from "@agentrail/sync";
import { memoryStore } from "@agentrail/workflow";
import { expect, it } from "vitest";
import { parseArgs } from "../src/args.ts";
import { runAsync } from "../src/main.ts";
import { nodeCommand, readDeviceProfile } from "../src/node.ts";
import { wireDeviceCoordinator } from "../src/node-admin.ts";

async function loopbackTls(dir: string) {
  const tls = join(dir, "openssl.cnf");
  await writeFile(
    tls,
    "[req]\nprompt=no\ndistinguished_name=dn\nx509_extensions=ext\n[dn]\nCN=localhost\n[ext]\nsubjectAltName=IP:127.0.0.1\nbasicConstraints=critical,CA:TRUE\n",
  );
  execFileSync(
    "openssl",
    [
      "req",
      "-x509",
      "-newkey",
      "rsa:2048",
      "-nodes",
      "-config",
      tls,
      "-days",
      "1",
      "-keyout",
      join(dir, "key"),
      "-out",
      join(dir, "cert"),
    ],
    { stdio: "ignore" },
  );
  return { cert: await readFile(join(dir, "cert")), key: await readFile(join(dir, "key")) };
}

it("enrolls over verified loopback TLS, records and enforces forget and self-retirement", async () => {
  const dir = await mkdtemp("/tmp/sf-p223-");
  const store = memoryStore();
  const stop = new AbortController();
  const closed: Promise<void>[] = [];
  let closeApi: (() => Promise<void>) | undefined;
  try {
    const { cert, key } = await loopbackTls(dir);
    const e = engine(store, "coord", directoryDomain());
    const admin = {
      actor: { kind: "user", id: "alice.chen" },
      authenticatedBy: { kind: "owner_socket" },
    } as const;
    await e.handle({
      key: "init",
      stream: "directory",
      actor: admin.actor,
      body: {
        kind: "initialize",
        id: admin.actor.id,
        github: { kind: "github", id: 123, login: "alice" },
        authenticatedBy: admin.authenticatedBy,
      },
    });
    const server = await wireDeviceCoordinator({
      engine: e,
      stateDir: dir,
      tls: { host: "127.0.0.1", port: 0, key, cert },
      routes: () => [{ prefix: "/test", handle: async (peer) => okResponse(peer) }],
      signal: stop.signal,
    });
    closed.push(server.closed);
    if (server.address.transport !== "https") throw Error("expected TLS");
    const origin = server.address.origin;
    const whois: unknown = JSON.parse(
      await readFile(
        new URL("../../../go/factory-net/internal/api/testdata/whois-user.json", import.meta.url),
        "utf8",
      ),
    );
    if (!isWhoIs(whois) || whois.kind !== "user") throw Error("invalid WhoIs golden");
    await e.handle({
      key: "add-admin",
      stream: "directory",
      actor: admin.actor,
      body: {
        kind: "add_user",
        user: {
          id: "other.admin",
          roles: ["admin"],
          identities: [{ kind: "tailnet", id: whois.user.id, login: whois.user.loginName }],
        },
        authenticatedBy: admin.authenticatedBy,
      },
    });
    let apiPort = 0;
    const hosts: string[] = [];
    const app = createApp({
      version: "test",
      me: admin.actor,
      source: memorySource([]),
      port: () => apiPort,
      team: {
        node: "coord",
        directory: async () => (await e.projections("directory")).directory,
        nodeAdmin: server.nodeAdmin,
        tailnet: {
          stateDir: dir,
          port: 0,
          hosts,
          net: {
            whois: async () => ({ ok: true, value: whois }),
            expose: async (input) => ({ ok: true, value: { ...input, tls: "none" } }),
            unexpose: async () => ({ ok: true, value: undefined }),
          },
        },
      },
    });
    const api = await serveNode({
      hostname: "127.0.0.1",
      port: 0,
      fetch(request) {
        request.headers.set(REMOTE_ADDR_HEADER, "100.64.0.1:1234");
        return app.fetchOn("tailnet")(request);
      },
    });
    closeApi = () => {
      app.closeStreams();
      return api.close();
    };
    apiPort = api.port;
    const remote = `http://127.0.0.1:${apiPort}`;
    hosts.push(new URL(remote).host);
    const token = async (...flags: string[]) => {
      const r = await runAsync(["node", "token", "replica", "test", ...flags, "--state-dir", dir], {
        cwd: dir,
      });
      expect(r.stderr).toBe("");
      expect(r.code).toBe(0);
      return r.stdout.trim();
    };
    const first = join(dir, "first");
    const command = async (args: string[], stateDir = first) => {
      const parsed = parseArgs(["node", ...args, "--state-dir", stateDir]);
      if (parsed.command !== "node") throw Error("invalid node args");
      return nodeCommand(parsed.args, { cwd: dir, ca: cert });
    };
    expect((await command(["join", origin, "test-token-invalid"])).code).toBe(1);
    await expect(readDeviceProfile(first)).rejects.toThrow();
    const invite = await token("--coordinator", remote);
    expect(await command(["join", origin, invite])).toMatchObject({ code: 0 });
    expect((await command(["join", origin, invite])).code).toBe(1);
    // Simulate interruption after the coordinator committed and before the CLI published the profile.
    await rm(join(first, "device-peer.json"));
    expect((await command(["join", origin, await token()])).code).toBe(0);
    const { node } = await readDeviceProfile(first);
    const probe = async (state: string, trusted: boolean) => {
      const transport = httpsTransport({
        node,
        key: await deviceKey(state),
        ...(trusted ? { ca: cert } : {}),
      });
      return transport.request(server.address, { method: "GET", path: "/test" });
    };
    expect(await probe(first, false)).toMatchObject({ ok: false });
    expect(await probe(first, true)).toMatchObject({ ok: true, value: { status: 200 } });
    const second = join(dir, "second");
    expect(await probe(second, true)).toMatchObject({ ok: true, value: { status: 403 } });
    expect((await command(["forget", node, "--coordinator", remote], dir)).code).toBe(0);
    expect(await probe(first, true)).toMatchObject({ ok: true, value: { status: 403 } });
    expect((await command(["join", origin, await token()], second)).code).toBe(0);
    const retiredKey = await deviceKey(second);
    expect((await command(["retire"], second)).code).toBe(0);
    await expect(readDeviceProfile(second)).rejects.toThrow();
    const retired = httpsTransport({ node, key: retiredKey, ca: cert });
    expect(await retired.request(server.address, { method: "GET", path: "/test" })).toMatchObject({
      ok: true,
      value: { status: 403 },
    });
    await expect(readFile(join(second, "device-origin.json"))).rejects.toMatchObject({
      code: "ENOENT",
    });
    const tagged = await token("--tag", "build", "--tag", "mac");
    expect(await command(["join", origin, tagged], second)).toMatchObject({ code: 0 });
    expect(deviceFingerprint(await deviceKey(second))).not.toBe(deviceFingerprint(retiredKey));
    const readmitted = await probe(second, true);
    expect(readmitted).toMatchObject({ ok: true, value: { status: 200 } });
    if (readmitted.ok)
      expect(JSON.parse(Buffer.from(readmitted.value.body).toString("utf8")).value).toMatchObject({
        roles: ["replica"],
        pools: ["test"],
        tags: ["build", "mac"],
      });
    expect((await e.projections("directory")).directory?.nodes?.map((n) => n.inactive)).toEqual([
      "forgotten",
      "retired",
      undefined,
    ]);
    const events = (await e.historyPage()).map(({ event }) => event);
    expect(events.find((event) => event.type === "node.joined")?.actor).toEqual({
      kind: "user",
      id: "other.admin",
    });
    expect(events.find((event) => event.type === "node.retired")?.actor).toEqual({
      kind: "user",
      id: "other.admin",
    });
    expect(await e.replay()).toMatchObject({ matches: true });
  } finally {
    stop.abort();
    await Promise.all([...closed, closeApi?.()]);
    await store.close();
    await rm(dir, { recursive: true, force: true });
  }
}, 30_000);

it("parses repeated node token tags without treating them as pools", () => {
  expect(
    parseArgs(["node", "token", "replica", "test", "--tag", "build", "--tag", "mac"]),
  ).toMatchObject({
    command: "node",
    args: { kind: "token", role: "replica", pools: ["test"], tags: ["build", "mac"] },
  });
  expect(parseArgs(["node", "token", "replica", "--tag"])).toMatchObject({ command: "error" });
});

it("answers HTTPS admission failures before an upload sends its body", async () => {
  const dir = await mkdtemp("/tmp/sf-p2-f31-");
  const stop = new AbortController();
  let closed: Promise<void> | undefined;
  try {
    const tls = await loopbackTls(dir);
    const key = generateKeyPairSync("ed25519").privateKey;
    const now = 1_000_000;
    const listener = httpsListener({
      host: "127.0.0.1",
      port: 0,
      ...tls,
      now: () => now,
      directory: {
        async grant(binding) {
          if (binding.node === "known" && binding.key === deviceFingerprint(key))
            return { role: "worker" };
        },
        async join() {},
        async retire() {},
      },
    });
    const server = await listener.listen(async () => okResponse(true), stop.signal);
    closed = server.closed;
    if (server.address.transport !== "https") throw Error("expected TLS");
    const origin = server.address.origin;
    const ca = tls.cert;
    const challenge = await new Promise<string>((resolve, reject) => {
      const out = request(origin, { path: DEVICE_ROUTES.challenge, ca }, (res) => {
        res.setEncoding("utf8");
        let body = "";
        res.on("data", (chunk) => {
          body += chunk;
        });
        res.on("end", () => resolve(JSON.parse(body).value));
        res.on("error", reject);
      });
      out.on("error", reject);
      out.end();
    });
    const upload = {
      method: "PUT",
      path: WORKER_ROUTES.blob.replace(":hash", `sha256:${"a".repeat(64)}`),
      body: Buffer.from("bytes"),
    } as const;
    const signed = signDeviceRequest(key, "known", challenge, upload, now);
    function send(
      headers: Record<string, string>,
      body?: Buffer,
      length = body?.length ?? SYNC_LIMITS.blobBytes,
    ) {
      return new Promise<number | undefined>((resolve, reject) => {
        const out = request(
          origin,
          {
            method: upload.method,
            path: upload.path,
            ca,
            headers: { ...headers, "content-length": String(length) },
            signal: AbortSignal.timeout(3000),
          },
          (res) => {
            res.resume();
            res.on("end", () => resolve(res.statusCode));
            res.on("error", reject);
          },
        );
        out.on("error", reject);
        if (body) out.end(body);
        else out.flushHeaders();
      });
    }
    expect(await send({})).toBe(401);
    expect(await send({ ...signed, "x-device-signature": "A".repeat(86) })).toBe(401);
    expect(await send(signDeviceRequest(key, "known", challenge, upload, now - 60_001))).toBe(401);
    const stranger = generateKeyPairSync("ed25519").privateKey;
    expect(await send(signDeviceRequest(stranger, "known", challenge, upload, now))).toBe(403);
    expect(await send(signed, upload.body)).toBe(200);
    expect(await send(signed)).toBe(401);
    const fresh = signDeviceRequest(key, "known", challenge, upload, now);
    expect(await send(fresh, Buffer.from("other"))).toBe(401);
    const oversized = signDeviceRequest(key, "known", challenge, upload, now);
    expect(await send(oversized, undefined, SYNC_LIMITS.blobBytes + 1)).toBe(413);
  } finally {
    stop.abort();
    await closed;
    await rm(dir, { recursive: true, force: true });
  }
}, 30_000);
