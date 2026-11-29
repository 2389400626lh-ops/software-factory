import { execFileSync } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { gitChangeHash } from "@agentrail/workflow";
import { expect, it } from "vitest";
import { deviceFingerprint } from "../src/device.ts";
import {
  DEVICE_ROUTES,
  httpsAuthenticator,
  httpsListener,
  httpsTransport,
  httpsWorkerRoutes,
} from "../src/https.ts";
import { syncServer } from "../src/routes.ts";
import { workerClient } from "../src/worker-client.ts";
import { coordinatorFor, HELLO, shaFor } from "./worker-harness.ts";

it("enrolls, claims, renews and reports a fenced git push across verified HTTPS", async () => {
  const dir = await mkdtemp("/tmp/sf-p3-22-");
  const stop = new AbortController();
  let closed: Promise<void> | undefined;
  try {
    const c = await coordinatorFor();
    const key = generateKeyPairSync("ed25519").privateKey;
    const device = { node: "laptop", key: deviceFingerprint(key) };
    const certFile = join(dir, "cert"),
      keyFile = join(dir, "key");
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
        "subjectAltName=IP:127.0.0.1",
        "-keyout",
        keyFile,
        "-out",
        certFile,
      ],
      { stdio: "ignore" },
    );
    let active = false;
    let unused = true;
    let ready = true;
    const directory = {
      async join(d: typeof device, token: string) {
        if (
          token !== "test-token-join" ||
          !unused ||
          d.key !== device.key ||
          d.node !== device.node
        )
          throw Object.assign(Error(), { name: "DeviceRefusal" });
        unused = false;
        active = true;
      },
      async grant(d: typeof device) {
        return active && d.key === device.key && d.node === device.node
          ? { role: "worker" as const, pools: ["local"], tags: ["build"] }
          : undefined;
      },
      async retire() {
        active = false;
      },
    };
    const auth = httpsAuthenticator(directory);
    const routes = httpsWorkerRoutes({
      authenticator: auth,
      service: c.t.scheduler.workers,
      ready: async () => ready,
      origin: "https://data.example.test",
      remaining: async (id, d) => (id.startsWith("dp:") && d.key === device.key ? 20000 : 0),
    });
    const cert = await readFile(certFile);
    const server = await httpsListener({
      host: "127.0.0.1",
      port: 0,
      cert,
      key: await readFile(keyFile),
      directory,
    }).listen(syncServer({ authenticator: auth, routes: [routes] }), stop.signal);
    closed = server.closed;
    const transport = httpsTransport({ node: device.node, key, ca: cert });
    const call = () =>
      transport.request(server.address, {
        method: "POST",
        path: DEVICE_ROUTES.join,
        body: Buffer.from(JSON.stringify("test-token-join")),
      });
    expect(await call()).toMatchObject({ ok: true, value: { status: 200 } });
    expect(await call()).toMatchObject({ ok: true, value: { status: 403 } });
    const client = workerClient({ coordinator: server.address, transport });
    const hello = { ...HELLO, httpsRelay: 1, pools: ["local", "foreign"] };
    const forged = { ...hello, tags: ["forged"] };
    expect((await client.hello(device.node, forged)).ok).toBe(false);
    expect(await client.hello(device.node, hello)).toMatchObject({
      ok: true,
      value: { pools: ["local"], tags: ["build"] },
    });
    await c.submit();
    const claim = () =>
      client.claim(device.node, { claimId: "test-claim", free: 1, waitMs: 0 }, stop.signal);
    ready = false;
    expect((await claim()).ok).toBe(false);
    ready = true;
    const got = await claim();
    if (!got.ok || !got.value) throw Error("missing assignment");
    expect(got.value.access).toMatchObject({
      httpsRelay: { origin: "https://data.example.test", grantId: `dp:${got.value.lease.leaseId}` },
    });
    const { lease, request, access } = got.value;
    expect(lease.remainingMs).toBeLessThanOrEqual(20000);
    expect((await client.renew(device.node, lease.fence)).ok).toBe(true);
    if (!access.git || !request.pushRef) throw Error("missing git capability");
    const headSha = shaFor(request);
    c.git.push(access.git.id, request.pushRef, headSha);
    const git = {
      repo: request.repo.slug,
      ref: request.pushRef,
      baseSha: request.repo.baseSha,
      baseRef: request.repo.baseRef,
      headSha,
    };
    expect(
      (
        await client.report(device.node, lease.fence, {
          outcome: {
            kind: "submitted",
            usage: { costUsd: 0 },
            artifacts: [{ name: "change", type: "git/change", hash: gitChangeHash(git), git }],
          },
        })
      ).ok,
    ).toBe(true);
    active = false;
    expect((await claim()).ok).toBe(false);
  } finally {
    stop.abort();
    await closed;
    await rm(dir, { recursive: true, force: true });
  }
}, 30000);
