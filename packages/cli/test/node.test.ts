import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { engine } from "@agentrail/core";
import { directoryDomain } from "@agentrail/directory";
import { deviceKey, httpsTransport, okResponse } from "@agentrail/sync";
import { memoryStore } from "@agentrail/workflow";
import { expect, it } from "vitest";
import { parseArgs } from "../src/args.ts";
import { runAsync } from "../src/main.ts";
import { nodeCommand, readDeviceProfile } from "../src/node.ts";
import { wireDeviceCoordinator } from "../src/node-admin.ts";

it("enrolls over verified loopback TLS, records and enforces forget and self-retirement", async () => {
  const dir = await mkdtemp("/tmp/sf-p223-");
  const store = memoryStore();
  const stop = new AbortController();
  const closed: Promise<void>[] = [];
  try {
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
    const cert = await readFile(join(dir, "cert"));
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
      tls: { host: "127.0.0.1", port: 0, key: await readFile(join(dir, "key")), cert },
      routes: () => [{ prefix: "/test", handle: async (peer) => okResponse(peer) }],
      signal: stop.signal,
    });
    closed.push(server.closed);
    if (server.address.transport !== "https") throw Error("expected TLS");
    const origin = server.address.origin;
    const token = async () => {
      const r = await runAsync(["node", "token", "worker", "test", "--state-dir", dir], {
        cwd: dir,
      });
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
    const invite = await token();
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
    expect((await command(["forget", node], dir)).code).toBe(0);
    expect(await probe(first, true)).toMatchObject({ ok: true, value: { status: 403 } });
    expect((await command(["join", origin, await token()], second)).code).toBe(0);
    expect((await command(["retire"], second)).code).toBe(0);
    await expect(readDeviceProfile(second)).rejects.toThrow();
    expect(await probe(second, true)).toMatchObject({ ok: true, value: { status: 403 } });
    expect((await e.projections("directory")).directory?.nodes?.map((n) => n.inactive)).toEqual([
      "forgotten",
      "retired",
    ]);
    expect(await e.replay()).toMatchObject({ matches: true });
  } finally {
    stop.abort();
    await Promise.all(closed);
    await store.close();
    await rm(dir, { recursive: true, force: true });
  }
}, 30_000);
