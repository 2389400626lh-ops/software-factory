import { execFileSync } from "node:child_process";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { request } from "node:http";
import { createServer, request as httpsRequest, type Server } from "node:https";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { API_ROUTES, TEAM_API_ROUTES } from "@agentrail/contracts";
import { afterEach, describe, expect, it } from "vitest";
import { wireWebTls } from "../../cli/src/up-web-tls.ts";
import { createFilePushSubscriptions } from "../../notify/src/index.ts";
import { createApp, memorySource } from "../../server/src/index.ts";
import { tailnetListener } from "../../server/src/listeners.ts";
import { ALICE, OWNER_ID, teamDirectory } from "../../server/test/team-app.ts";
import { isWhoIs, type NetClient } from "../src/client.ts";
import { REMOTE_ADDR_HEADER, type Status } from "../src/types.ts";

const host = "factory.test";
const origin = `https://${host}`;
const cleanup: (() => Promise<unknown>)[] = [];

afterEach(async () => {
  while (cleanup.length) await cleanup.pop()?.();
});

async function tempDir() {
  const dir = await mkdtemp(join(tmpdir(), "f55-"));
  cleanup.push(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

async function certificate(dir: string) {
  const certFile = join(dir, "test.crt");
  const keyFile = join(dir, "test.key");
  const config = join(dir, "openssl.cnf");
  await writeFile(
    config,
    "[req]\nprompt=no\ndistinguished_name=dn\nx509_extensions=ext\n[dn]\nCN=factory.test\n[ext]\nsubjectAltName=DNS:factory.test\n",
  );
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
      "-config",
      config,
      "-keyout",
      keyFile,
      "-out",
      certFile,
    ],
    { stdio: "ignore" },
  );
  return { certFile, keyFile };
}

describe("the coordinator's private web exposure", () => {
  it("registers a tailnet user's push subscription over trusted HTTPS and enforces Host and Origin", async () => {
    const stateDir = await tempDir();
    const files = await certificate(stateDir);
    const cert = await readFile(files.certFile);
    const who: unknown = JSON.parse(
      await readFile(
        new URL("../../../go/factory-net/internal/api/testdata/whois-user.json", import.meta.url),
        "utf8",
      ),
    );
    if (!isWhoIs(who)) throw new Error("invalid WhoIs golden");
    let edge: Server | undefined;
    const close = async () => {
      const server = edge;
      edge = undefined;
      if (server) {
        await new Promise<void>((resolve) => {
          server.close(() => resolve());
          server.closeAllConnections();
        });
      }
      return { ok: true as const, value: undefined };
    };
    cleanup.push(close);

    const net: Pick<NetClient, "expose" | "unexpose" | "whois" | "status"> = {
      // Fake only factory-net's terminating reverse proxy. The Go tests exercise its real TLS.
      async expose(req) {
        expect(req).toMatchObject({ port: 443, tls: "files", tlsFiles: files, private: true });
        const socketPath = req.target.slice("unix:".length);
        edge = createServer({ cert, key: await readFile(files.keyFile) }, (incoming, response) => {
          const upstream = request(
            {
              socketPath,
              method: incoming.method,
              path: incoming.url,
              headers: { ...incoming.headers, [REMOTE_ADDR_HEADER]: "100.64.0.1:1234" },
            },
            (result) => {
              response.writeHead(result.statusCode ?? 502, result.headers);
              result.pipe(response);
            },
          );
          upstream.on("error", () => response.writeHead(502).end());
          incoming.pipe(upstream);
        });
        const server = edge;
        await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
        return { ok: true, value: { port: 443, target: req.target, tls: req.tls ?? "none" } };
      },
      unexpose: close,
      whois: async () => ({ ok: true, value: who }),
      status: async () => ({ ok: true, value: status() }),
    };
    const { listener: options, origin: webOrigin } = await wireWebTls({
      stateDir,
      net,
      port: 443,
      configDir: stateDir,
      https: { cert_file: "test.crt", key_file: files.keyFile },
    });
    expect(webOrigin).toBe(origin);
    expect(options.hosts).toEqual([host]);
    const subscriptions = createFilePushSubscriptions(join(stateDir, "push.json"));
    const app = createApp({
      source: memorySource([]),
      version: "test",
      me: { kind: "user", id: OWNER_ID },
      port: () => 12345,
      team: { directory: teamDirectory, node: "factory", tailnet: options },
      push: { publicKey: "test-vapid-public-key", subscriptions },
    });
    const handle = app.fetchOn("tailnet");
    const listener = await tailnetListener(options, async (req) => {
      const res = await handle(req);
      res.headers.set("x-test-request-origin", new URL(req.url).origin);
      return res;
    });
    cleanup.push(listener.close);
    const address = edge?.address() as AddressInfo;
    const call = (method: string, path: string, headers: Record<string, string>, body?: string) =>
      new Promise<{ status: number | undefined; requestOrigin: unknown }>((resolve, reject) => {
        const req = httpsRequest(
          {
            host: "127.0.0.1",
            port: address.port,
            servername: host,
            ca: cert,
            method,
            path,
            headers: { host, ...headers },
            agent: false,
          },
          (res) => {
            res.resume();
            res.once("end", () =>
              resolve({
                status: res.statusCode,
                requestOrigin: res.headers["x-test-request-origin"],
              }),
            );
          },
        );
        req.on("error", reject);
        req.end(body);
      });
    expect(await call("GET", API_ROUTES.health, {})).toEqual({
      status: 200,
      requestOrigin: origin,
    });
    const pair = await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, [
      "deriveBits",
    ]);
    const endpoint = "https://push.example.test/send/test-browser";
    const body = JSON.stringify({
      endpoint,
      keys: {
        p256dh: Buffer.from(await crypto.subtle.exportKey("raw", pair.publicKey)).toString(
          "base64url",
        ),
        auth: Buffer.from(crypto.getRandomValues(new Uint8Array(16))).toString("base64url"),
      },
    });
    const path = TEAM_API_ROUTES.pushSubscriptions;
    const headers = { origin, "content-type": "application/json" };
    expect(await call("POST", path, headers, body)).toEqual({ status: 201, requestOrigin: origin });
    expect(subscriptions.list(ALICE).map((entry) => entry.endpoint)).toEqual([endpoint]);
    expect((await call("POST", path, { ...headers, origin: `http://${host}` }, body)).status).toBe(
      403,
    );
    expect((await call("GET", API_ROUTES.health, { host: "other.test" })).status).toBe(403);
  }, 10_000);

  it("keeps HTTP without HTTPS settings and maps Tailscale HTTPS to the full DNS name", async () => {
    const net: Parameters<typeof wireWebTls>[0]["net"] = {
      status: async () => ({ ok: true, value: status() }),
      whois: async () => ({ ok: false, error: { code: "not_found", message: "no peer" } }),
      expose: async () => ({ ok: false, error: { code: "internal", message: "not used" } }),
      unexpose: async () => ({ ok: true, value: undefined }),
    };
    const base = { net, stateDir: "/tmp", configDir: "/tmp" };
    const http = await wireWebTls({ ...base, port: 80 });
    expect(http.origin).toBe(`http://${host}`);
    expect(http.listener.hosts).toEqual(["factory", host]);
    expect(http.listener.tls).toBeUndefined();
    const https = await wireWebTls({ ...base, port: 8443, https: "tailscale" });
    expect(https.origin).toBe(`https://${host}:8443`);
    expect(https.listener.hosts).toEqual([`${host}:8443`]);
    expect(https.listener.tls).toBe("tailnet-cert");
  });

  it("includes the certificate startup error and removes its private socket", async () => {
    const stateDir = await tempDir();
    await expect(
      tailnetListener(
        {
          stateDir,
          hosts: [host],
          port: 443,
          tls: "tailnet-cert",
          net: {
            whois: async () => ({ ok: false, error: { code: "not_found", message: "no peer" } }),
            expose: async () => ({
              ok: false,
              error: { code: "conflict", message: "enable HTTPS in Tailscale" },
            }),
            unexpose: async () => ({ ok: true, value: undefined }),
          },
        },
        () => new Response(),
      ),
    ).rejects.toThrow("enable HTTPS in Tailscale");
    expect(await readdir(stateDir)).toEqual([]);
  });
});

function status(): Status {
  return {
    backendState: "Running",
    version: "test",
    tailscaleVersion: "test",
    controlURL: "",
    certDomains: [host],
    peers: [],
    health: [],
    exposed: [],
    self: {
      id: "test-node",
      dnsName: `${host}.`,
      hostName: "factory",
      tailscaleIPs: [],
      tags: [],
      online: true,
    },
  };
}
