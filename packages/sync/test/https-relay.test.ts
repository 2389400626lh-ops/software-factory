import { createPrivateKey, createPublicKey } from "node:crypto";
import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { signRelayRequest, verifyRelaySignature } from "../src/relay-auth.ts";

it("agrees with Go on the relay signature and both credential fields", () => {
  const v = JSON.parse(
    readFileSync(
      new URL(
        "../../../go/factory-net/internal/relayproof/testdata/admission.json",
        import.meta.url,
      ),
      "utf8",
    ),
  );
  const key = createPublicKey({
    key: Buffer.from(v.headers["x-device-public"], "base64url"),
    type: "spki",
    format: "der",
  });
  const exporter = Buffer.from(v.exporter, "base64url");
  const fakeKey = createPrivateKey({
    format: "der",
    type: "pkcs8",
    key: Buffer.concat([
      Buffer.from("302e020100300506032b657004220420", "hex"),
      Buffer.alloc(32, 0x42),
    ]),
  });
  const signed = signRelayRequest(
    v,
    fakeKey,
    v.headers["x-factory-node"],
    v.headers["x-factory-grant"],
    exporter,
    Number(v.headers["x-device-time"]),
    v.headers["x-device-nonce"],
  );
  expect(signed["x-device-signature"]).toBe(v.headers["x-device-signature"]);
  expect(verifyRelaySignature(v, key, exporter)).toBe(true);
  for (const name of ["authorization", "x-api-key", "x-device-nonce", "x-factory-grant"])
    expect(
      verifyRelaySignature({ ...v, headers: { ...v.headers, [name]: "different" } }, key, exporter),
    ).toBe(false);
});

import { spawn } from "node:child_process";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { connect } from "node:tls";
import { relayExporter } from "../src/relay-auth.ts";

it("exports the same 32 bytes as Go on a verified TLS 1.3 connection", async () => {
  const proc = spawn("go", ["run", "./internal/relayproof/testdata/peer"], {
    cwd: new URL("../../../go/factory-net/", import.meta.url),
    stdio: ["pipe", "pipe", "inherit"],
  });
  const closed = once(proc, "close");
  const lines = createInterface({ input: proc.stdout });
  try {
    const [line] = await Promise.race([
      once(lines, "line"),
      closed.then(() => {
        throw new Error("Go TLS peer exited");
      }),
    ]);
    const { origin, ca } = JSON.parse(line);
    const url = new URL(origin);
    const socket = connect({
      host: url.hostname,
      port: Number(url.port),
      ca,
      minVersion: "TLSv1.3",
    });
    try {
      await once(socket, "secureConnect");
      const expected = relayExporter(socket).toString("base64url");
      socket.write(`GET / HTTP/1.0\r\nHost: ${url.host}\r\n\r\n`);
      const chunks = [];
      for await (const chunk of socket) chunks.push(chunk);
      expect(Buffer.concat(chunks).toString().split("\r\n\r\n")[1]).toBe(expected);
    } finally {
      socket.destroy();
    }
  } finally {
    proc.stdin.end();
    await closed;
  }
}, 60000);
