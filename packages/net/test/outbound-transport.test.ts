// Synthetic DNS answers and a loopback TLS peer exercise the outbound HTTPS policy.
import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:https";
import { isIP } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TLSSocket } from "node:tls";
import { expect, it } from "vitest";
import { createOutboundTransport } from "../src/outbound-transport.ts";

it("rejects the whole DNS answer if any address is excluded", async () => {
  for (const address of [
    "127.0.0.1",
    "10.1.2.3",
    "172.16.1.1",
    "192.168.1.1",
    "169.254.169.254",
    "100.100.100.200",
    "::1",
    "fe80::1",
    "fd7a:115c:a1e0::1",
    "::ffff:a00:1",
    "not an address",
  ]) {
    const send = createOutboundTransport({
      lookup: async () => [{ address: "8.8.8.8" }, { address }],
      request() {
        throw new Error("unexpected dial");
      },
    });
    await expect(send(new URL("https://provider.example/token"), {})).rejects.toThrow(
      "Outbound destination refused",
    );
  }
});

it("dials the approved IP with the original TLS name and HTTP authority", async () => {
  const dir = await mkdtemp(join(tmpdir(), "sf-p2-30-transport-"));
  const keyFile = join(dir, "key.pem");
  const certFile = join(dir, "cert.pem");
  try {
    execFileSync(
      "openssl",
      [
        "req",
        "-x509",
        "-nodes",
        "-newkey",
        "rsa:2048",
        "-days",
        "1",
        "-subj",
        "/CN=provider.example",
        "-addext",
        "subjectAltName=DNS:provider.example",
        "-keyout",
        keyFile,
        "-out",
        certFile,
      ],
      { stdio: "ignore" },
    );
    const [key, cert] = await Promise.all([readFile(keyFile), readFile(certFile)]);
    const seen: unknown[] = [];
    const server = createServer({ key, cert }, async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk);
      seen.push([
        req.url,
        req.headers.host,
        (req.socket as TLSSocket).servername,
        req.headers["content-type"],
        Buffer.concat(chunks).toString(),
      ]);
      res.writeHead(302, { location: "https://other.example/redirect" }).end("fixture");
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const addr = server.address();
      if (!addr || typeof addr === "string") throw new Error("fixture unavailable");
      const lookupCalls: string[] = [];
      const dialed: unknown[] = [];
      const { request } = await import("node:https");
      const send = createOutboundTransport({
        lookup: async (name) => {
          lookupCalls.push(name);
          return [{ address: "8.8.8.8" }];
        },
        request: (options, callback) => {
          dialed.push([options.hostname, options.servername]);
          // Re-route the approved public IP to the local fixture without changing TLS identity.
          expect(isIP(options.hostname ?? "")).toBe(4);
          return request({ ...options, hostname: "127.0.0.1", ca: cert }, callback);
        },
      });
      const url = new URL(`https://provider.example:${addr.port}/token?q=1`);
      const init = {
        method: "POST",
        headers: { host: "other.example" },
        body: new URLSearchParams({ grant_type: "test-token-fixture" }),
      };
      const response = await send(url, { ...init, redirect: "manual" });
      expect(response.status).toBe(302);
      expect(await response.text()).toBe("fixture");
      await expect(send(url, { ...init, redirect: "error" })).rejects.toThrow("redirect");
      expect(lookupCalls).toEqual(["provider.example", "provider.example"]);
      expect(dialed).toEqual(Array(2).fill(["8.8.8.8", "provider.example"]));
      expect(seen).toEqual(
        Array(2).fill([
          "/token?q=1",
          url.host,
          "provider.example",
          "application/x-www-form-urlencoded;charset=UTF-8",
          "grant_type=test-token-fixture",
        ]),
      );
      await expect(send(new URL(`https://wrong.example:${addr.port}/token`), {})).rejects.toThrow();
      expect(seen).toHaveLength(2);
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  } finally {
    await rm(dir, { force: true, recursive: true });
  }
}, 30_000);

it("honors cancellation during DNS and refuses an empty lookup", async () => {
  const url = new URL("https://provider.example/token");
  const controller = new AbortController();
  const send = createOutboundTransport({ lookup: () => new Promise(() => {}) });
  const response = send(url, { signal: controller.signal });
  controller.abort();
  await expect(response).rejects.toMatchObject({ name: "AbortError" });
  await expect(createOutboundTransport({ lookup: async () => [] })(url, {})).rejects.toThrow(
    "Outbound destination refused",
  );
});
