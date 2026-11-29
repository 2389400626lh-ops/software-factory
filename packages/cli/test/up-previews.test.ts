import { createHash } from "node:crypto";
import { lstat, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import type { ExposeRequest, Status } from "@agentrail/net";
import { expect, it } from "vitest";
import { wirePreviews } from "../src/up-previews.ts";

// Linux preview names carry a hash of the boot ID and /proc/self/ns/pid.
const namespaceTag = (pidNamespace: string) =>
  createHash("sha256").update(`fixture-boot:${pidNamespace}`).digest("hex").slice(0, 16);
const localNamespace = namespaceTag("pid:[4026531836]");
const foreignNamespace = namespaceTag("pid:[4026531837]");

it("publishes a private socket with configured HTTPS and unpublishes under the worker owner", async () => {
  const exposures: ExposeRequest[] = [];
  let removed: unknown;
  const wired = wirePreviews({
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
  if (!wired) throw new Error("expected publisher");
  const handle = await wired.publish({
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
      owner: `factory-preview:worker.test:${basename(dirname(exposures[0]?.target ?? ""))}`,
    });
  } finally {
    await handle.close();
  }
  expect(removed).toEqual([7421, exposures[0]?.owner]);
});

it("only permits loopback in solo mode and rejects invalid ranges", () => {
  const common = { configDir: ".", node: "test" };
  expect(wirePreviews({ ...common, mode: "team" })).toBeUndefined();
  expect(wirePreviews({ ...common, mode: "https" })).toBeUndefined();
  expect(wirePreviews({ ...common, mode: "solo" })?.publish).toBeTypeOf("function");
  expect(() => wirePreviews({ ...common, mode: "solo", previewPorts: "7000-6900" })).toThrow();
});

it("reaps dead worker exposures with matching or legacy names and skips foreign namespaces", async () => {
  const removed: unknown[] = [];
  const wired = wirePreviews({
    node: "worker.test",
    configDir: ".",
    mode: "tailnet",
    previewNamespace: localNamespace,
    net: {
      async status() {
        return {
          ok: true,
          value: {
            exposed: [
              { port: 7400, target: "unix:/tmp/sf-pv-2147483647-AbCdEf/gate.sock", tls: "none" },
              {
                port: 7401,
                target: `unix:/tmp/sf-pv-${process.pid}-AbCdEf/gate.sock`,
                tls: "none",
              },
              { port: 7402, target: "unix:/tmp/sf-web-AbCdEf/server.sock", tls: "none" },
              {
                port: 7403,
                target: `unix:/tmp/sf-pv-2147483647-v3-${localNamespace}-AbCdEf/gate.sock`,
                tls: "none",
              },
              {
                port: 7404,
                target: `unix:/tmp/sf-pv-2147483647-v3-${foreignNamespace}-AbCdEf/gate.sock`,
                tls: "none",
              },
            ],
          } as Status,
        };
      },
      async whois() {
        throw new Error("Unexpected viewer");
      },
      async expose() {
        throw new Error("Unexpected publication");
      },
      async unexpose(port, owner) {
        removed.push([port, owner]);
        return { ok: true, value: undefined };
      },
    },
  });
  await wired?.reapOrphans();
  expect(removed).toEqual([
    [7400, "factory-preview:worker.test:2147483647"],
    [7403, `factory-preview:worker.test:sf-pv-2147483647-v3-${localNamespace}-AbCdEf`],
  ]);
});

it("sweeps unlisted preview directories and unpublishes a reused PID's stale gate", async () => {
  const gate = await mkdtemp(`/tmp/sf-pv-${process.pid}-v2-`);
  const docker = await mkdtemp("/tmp/sf-pv-2147483647-v2-");
  const foreign = await mkdtemp(`/tmp/sf-pv-2147483647-v3-${foreignNamespace}-`);
  const removed: unknown[] = [];
  try {
    await writeFile(join(gate, "owner-start"), "fixture-old-process");
    await writeFile(join(docker, "owner-start"), "fixture-exited-process");
    await mkdir(join(docker, "relay"));
    const wired = wirePreviews({
      node: "worker.test",
      configDir: ".",
      mode: "tailnet",
      previewNamespace: localNamespace,
      net: {
        async status() {
          return {
            ok: true,
            value: {
              exposed: [{ port: 7400, target: `unix:${gate}/gate.sock`, tls: "none" }],
            } as Status,
          };
        },
        async whois() {
          throw new Error("Unexpected viewer");
        },
        async expose() {
          throw new Error("Unexpected publication");
        },
        async unexpose(port, owner) {
          removed.push([port, owner]);
          return { ok: true, value: undefined };
        },
      },
    });
    await wired?.reapOrphans();
    expect(removed).toEqual([[7400, `factory-preview:worker.test:${basename(gate)}`]]);
    await expect(lstat(gate)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(lstat(docker)).rejects.toMatchObject({ code: "ENOENT" });
    expect((await lstat(foreign)).isDirectory()).toBe(true);
  } finally {
    await rm(gate, { recursive: true, force: true });
    await rm(docker, { recursive: true, force: true });
    await rm(foreign, { recursive: true, force: true });
  }
});
