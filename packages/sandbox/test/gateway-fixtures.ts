import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { MODEL_PROXY_PLACEHOLDER_KEY } from "@agentrail/harness";
import type { Sandbox } from "../src/index.ts";

export const gatewayImage = "sf-p1-30-gateway:local";
export const runnerImage = "sf-p1-30-runner:local";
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

export async function modelFixture() {
  const received: { key: string | string[] | undefined; bearer: string | undefined }[] = [];
  const server = createServer((req, res) => {
    received.push({ key: req.headers["x-api-key"], bearer: req.headers.authorization });
    res.end("fixture response");
  });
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
