import { execFileSync } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { request } from "node:https";
import { join } from "node:path";
import { expect, it } from "vitest";
import { okResponse } from "../src/codec.ts";
import { DEVICE_ROUTES, httpsListener, httpsTransport } from "../src/https.ts";

it("requires the verified client certificate and Ed25519 proof to name the same key", async () => {
  const dir = await mkdtemp("/tmp/sf-p3-22-ca-");
  const stop = new AbortController();
  let closed: Promise<void> | undefined;
  try {
    const run = (...args: string[]) => execFileSync("openssl", args, { cwd: dir, stdio: "ignore" });
    run(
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
      "subjectAltName=DNS:localhost,IP:127.0.0.1",
      "-keyout",
      "ca.key",
      "-out",
      "ca.crt",
    );
    const device = generateKeyPairSync("ed25519").privateKey;
    const devicePem = device.export({ type: "pkcs8", format: "pem" });
    await writeFile(join(dir, "device.key"), devicePem, { mode: 0o600 });
    run("req", "-new", "-key", "device.key", "-subj", "/CN=worker", "-out", "device.csr");
    run(
      "x509",
      "-req",
      "-in",
      "device.csr",
      "-CA",
      "ca.crt",
      "-CAkey",
      "ca.key",
      "-CAcreateserial",
      "-days",
      "1",
      "-out",
      "device.crt",
    );
    const ca = await readFile(join(dir, "ca.crt")),
      cert = await readFile(join(dir, "device.crt"));
    const server = await httpsListener({
      host: "127.0.0.1",
      port: 0,
      cert: ca,
      key: await readFile(join(dir, "ca.key")),
      clientCa: ca,
      directory: {
        grant: async () => ({ role: "worker" }),
        join: async () => {},
        retire: async () => {},
      },
    }).listen(async () => okResponse(true), stop.signal);
    closed = server.closed;
    if (server.address.transport !== "https") throw Error("missing HTTPS");
    const send = (key: typeof device) =>
      httpsTransport({ node: "worker", key, ca, clientIdentity: { cert, key: devicePem } }).request(
        server.address,
        { method: "POST", path: "/test" },
      );
    expect(await send(device)).toMatchObject({ ok: true, value: { status: 200 } });
    expect(await send(generateKeyPairSync("ed25519").privateKey)).toMatchObject({
      ok: true,
      value: { status: 403 },
    });
    for (const field of [{ headers: { host: "other.invalid" } }, { servername: "other.invalid" }]) {
      const status = await new Promise<number | undefined>((resolve, reject) => {
        const r = request(
          server.address.transport === "https" ? server.address.origin : "",
          { path: DEVICE_ROUTES.challenge, ca, cert, key: devicePem, ...field },
          (res) => {
            res.resume();
            resolve(res.statusCode);
          },
        );
        r.on("error", reject);
        r.end();
      }).catch(() => 403);
      expect(status).toBe(403);
    }
  } finally {
    stop.abort();
    await closed;
    await rm(dir, { recursive: true, force: true });
  }
});
