import { lstat } from "node:fs/promises";
import { expect, it } from "vitest";
import type { ExposeRequest, Status } from "../../net/src/index.ts";
import { wirePreviews } from "../src/up-previews.ts";

it("publishes a private socket with configured HTTPS and unpublishes under the worker owner", async () => {
  const exposures: ExposeRequest[] = [];
  let removed: unknown;
  const publish = wirePreviews({
    mode: "tailnet",
    node: "worker.test",
    configDir: "/factory",
    previewPorts: "7421-7422",
    https: { cert_file: "./cert.pem", key_file: "./key.pem" },
    net: {
      async whois() {
        return { ok: false, error: { code: "forbidden", message: "fixture" } };
      },
      async status() {
        return { ok: true, value: { self: { dnsName: "worker.test." } } as Status };
      },
      async expose(req) {
        exposures.push(req);
        const socket = await lstat(req.target.slice("unix:".length));
        expect(socket.isSocket()).toBe(true);
        expect(socket.mode & 0o777).toBe(0o600);
        return { ok: true, value: { port: req.port, target: req.target, tls: req.tls ?? "none" } };
      },
      async unexpose(port, owner) {
        removed = [port, owner];
        return { ok: true, value: undefined };
      },
    },
  });
  if (!publish) throw new Error("expected publisher");
  const handle = await publish({
    port: 3000,
    target: new URL("http://127.0.0.1:3000"),
    signal: new AbortController().signal,
    alive: () => true,
    viewer: async () => false,
  });
  try {
    expect(handle.url).toBe("https://worker.test:7421");
    expect(exposures[0]).toMatchObject({
      port: 7421,
      private: true,
      tls: "files",
      tlsFiles: { certFile: "/factory/cert.pem", keyFile: "/factory/key.pem" },
      owner: "factory-preview:worker.test",
    });
  } finally {
    await handle.close();
  }
  expect(removed).toEqual([7421, "factory-preview:worker.test"]);
});

it("only permits loopback in solo mode and rejects invalid ranges", () => {
  const common = { configDir: ".", node: "test" };
  expect(wirePreviews({ ...common, mode: "team" })).toBeUndefined();
  expect(wirePreviews({ ...common, mode: "https" })).toBeUndefined();
  expect(wirePreviews({ ...common, mode: "solo" })).toBeTypeOf("function");
  expect(() => wirePreviews({ ...common, mode: "solo", previewPorts: "7000-6900" })).toThrow();
});
