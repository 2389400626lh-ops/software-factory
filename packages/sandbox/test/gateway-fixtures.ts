// Synthetic local services following ADR-0005 and ADR-0011.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer, type RequestListener } from "node:http";
import { createServer as createTlsServer } from "node:https";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { MODEL_PROXY_PLACEHOLDER_KEY } from "@agentrail/harness";
import type { Sandbox } from "../src/index.ts";

export const gatewayImage = "sf-p2-10-gateway:local";
export const runnerImage = "sf-p2-10-runner:local";
export const testToken = "test-token-egress-fixture";
export const exec = promisify(execFile);

let built: Promise<unknown> | undefined;
export function buildImages() {
  const module = fileURLToPath(new URL("../../../go/factory-net/", import.meta.url));
  const runner = fileURLToPath(new URL("../../agent-stage/test/", import.meta.url));
  built ??= Promise.all([
    exec("docker", [
      "build",
      "-q",
      "-f",
      `${module}Dockerfile.gateway`,
      "-t",
      gatewayImage,
      module,
    ]),
    exec("docker", ["build", "-q", "-t", runnerImage, runner]),
  ]);
  return built;
}

// Synthetic loopback MCP endpoint following ADR-0005. Its certificate and key
// exist only for this test invocation.
export async function mcpFixture() {
  const dir = await mkdtemp(join(tmpdir(), "sf-p2-10-cert-"));
  try {
    const key = join(dir, "key");
    const cert = join(dir, "cert");
    const serverName = "gateway.factory.internal";
    await exec("openssl", [
      "req",
      "-x509",
      "-newkey",
      "rsa:2048",
      "-nodes",
      "-days",
      "1",
      "-subj",
      `/CN=${serverName}`,
      "-addext",
      `subjectAltName=DNS:${serverName}`,
      "-keyout",
      key,
      "-out",
      cert,
    ]);
    const caPem = await readFile(cert, "utf8");
    const peer = await modelFixture({ key: await readFile(key), cert: caPem });
    return { ...peer, tls: { port: peer.port, serverName, caPem } };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

export async function modelFixture(tls?: { key: Buffer; cert: string }) {
  const received: { key: string | string[] | undefined; bearer: string | undefined }[] = [];
  const listener: RequestListener = (req, res) => {
    received.push({ key: req.headers["x-api-key"], bearer: req.headers.authorization });
    res.end("fixture response");
  };
  const server = tls ? createTlsServer(tls, listener) : createServer(listener);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    host: `host.docker.internal:${port}`,
    port,
    received,
    async close() {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

async function collect(stream: AsyncIterable<Uint8Array>) {
  const chunks: Uint8Array[] = [];
  for await (const chunk of stream) chunks.push(chunk);
  return Buffer.concat(chunks).toString();
}

export async function checked(box: Sandbox, argv: string[]) {
  const proc = await box.exec(argv, { timeoutMs: 30_000 });
  const [out, err, exit] = await Promise.all([
    collect(proc.stdout),
    collect(proc.stderr),
    proc.exit,
  ]);
  const line = /File "<string>", line (\d+)/.exec(err)?.[1];
  assert.deepEqual(
    exit,
    { reason: "exit", code: 0 },
    `Sandbox probe failed${line ? ` on Python line ${line}` : ""}`,
  );
  return out.trim();
}

export async function sendPlaceholder(box: Sandbox, host: string) {
  await checked(box, [
    "python3",
    "-c",
    `
import http.client, sys
host, placeholder = sys.argv[1:]
for headers in ({"x-api-key":placeholder}, {"Authorization":"Bearer "+placeholder}):
    client = http.client.HTTPConnection(host,timeout=5)
    client.request("POST","/model",body=b"fixture",headers=headers)
    res = client.getresponse()
    assert res.status == 200 and res.read() == b"fixture response"
    client.close()
`,
    host,
    MODEL_PROXY_PLACEHOLDER_KEY,
  ]);
}
