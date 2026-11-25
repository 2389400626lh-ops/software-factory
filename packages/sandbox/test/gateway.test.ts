import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { startFakeGitProxy } from "../../agent-stage/test/fake-git-proxy.ts";
import { forgeRepository } from "../../agent-stage/test/support.ts";
import { createDockerProvider } from "../src/docker.ts";
import { gatewayRoutes } from "../src/gateway.ts";
import { exchange } from "../src/transport.ts";
import {
  buildImages,
  checked,
  exec,
  gatewayImage,
  modelFixture,
  runnerImage,
  sendPlaceholder,
  testToken,
} from "./gateway-fixtures.ts";

const available =
  spawnSync("docker", ["info", "--format", "{{.ServerVersion}}"], { timeout: 15_000 }).status === 0;
const suite = available || process.env.CI === "true" ? describe : describe.skip;
const docker = async (...args: string[]) => (await exec("docker", args)).stdout.trim();

it("rejects unsupported authorities and unresolvable or misplaced bindings", async () => {
  const host = "host.docker.internal:1234";
  const secretBindings = [{ host, name: "model-run-reference" }];
  const spec = { ttlMs: 1000, secretBindings };
  const resolve = async () => testToken;
  expect(createDockerProvider({ image: "unused" }).capabilities().secretInjection).toBe(false);
  expect(
    createDockerProvider({ image: "unused", resolveSecret: resolve }).capabilities()
      .secretInjection,
  ).toBe(true);
  for (const mode of ["deny-all", "allow-all"] as const) {
    await expect(gatewayRoutes({ ...spec, network: { mode } }, resolve)).rejects.toMatchObject({
      code: "invalid",
    });
  }
  for (const invalid of [
    "example.test:443",
    "0.0.0.0/0",
    "*.docker.internal:80",
    "host.docker.internal",
    "host.docker.internal:65536",
  ]) {
    await expect(
      gatewayRoutes({ ...spec, network: { mode: "allowlist", allow: [invalid] } }, resolve),
    ).rejects.toMatchObject({ code: "unsupported" });
  }
  const valid = { ...spec, network: { mode: "allowlist" as const, allow: [host] } };
  await expect(
    gatewayRoutes({ ...valid, secretBindings: [...secretBindings, ...secretBindings] }, resolve),
  ).rejects.toMatchObject({ code: "invalid" });
  await expect(
    gatewayRoutes({ ...spec, network: { mode: "allowlist", allow: [] } }, resolve),
  ).rejects.toMatchObject({ code: "invalid" });
  await expect(
    gatewayRoutes(valid, async () => {
      throw new Error(testToken);
    }),
  ).rejects.toMatchObject({ code: "unavailable", message: "Could not resolve gateway binding" });
});

suite("Docker sandbox egress", () => {
  const cleanup: (() => Promise<unknown>)[] = [];
  afterEach(async () => {
    const failures: unknown[] = [];
    for (const dispose of cleanup.splice(0).reverse()) {
      try {
        await dispose();
      } catch (e) {
        failures.push(e);
      }
    }
    if (failures.length) throw new AggregateError(failures, "Fixture cleanup failed");
  });

  it("reaches only the two host proxies and keeps the binding outside the box", async () => {
    assert(available, "CI requires a Docker daemon");
    await buildImages();
    const prefix = `sf-p1-30-test-${randomUUID()}`;
    const model = await modelFixture();
    cleanup.push(model.close);
    const denied = await modelFixture();
    cleanup.push(denied.close);
    const repo = await forgeRepository();
    cleanup.push(repo.dispose);
    const git = await startFakeGitProxy(repo.bare);
    cleanup.push(() => git.stop());
    const ref = "refs/heads/factory/fixture/result";
    const session = await git.open({
      runId: "fixture",
      stage: { id: "implement", attempt: 1 },
      repo: "fixture/repo",
      upstream: "https://example.invalid/fixture/repo.git",
      pushRefs: [ref],
      expiresAt: Date.now() + 120_000,
      reach: "loopback",
      credential: async () => ({
        ok: true,
        value: { token: "test-token-git", expiresAt: Date.now() + 120_000 },
      }),
    });
    assert(session.ok);
    const remote = new URL(session.value.remoteUrl);
    const peer = `${prefix}-peer`;
    await docker(
      "run",
      "-d",
      "--rm",
      "--name",
      peer,
      "--network",
      "bridge",
      "--entrypoint",
      "sleep",
      runnerImage,
      "180",
    );
    cleanup.push(() => docker("rm", "-f", peer));
    const [peerIP, bridgeIP] = (
      await docker(
        "inspect",
        "--format",
        "{{.NetworkSettings.Networks.bridge.IPAddress}} {{.NetworkSettings.Networks.bridge.Gateway}}",
        peer,
      )
    ).split(" ");
    assert(peerIP && bridgeIP);
    const provider = createDockerProvider({
      image: runnerImage,
      gatewayImage,
      containerNamePrefix: prefix,
      resolveSecret: async ({ name, host }) =>
        name === "run/fixture/model" && host === model.host ? testToken : undefined,
    });
    const box = await provider.create({
      ttlMs: 120_000,
      network: { mode: "allowlist", allow: [model.host, remote.host] },
      secretBindings: [{ name: "run/fixture/model", host: model.host }],
    });
    cleanup.push(() => box.destroy());
    const name = `${prefix}-${box.id}`;
    const sidecar = `${name}-gateway`;
    await sendPlaceholder(box, model.host);
    assert(
      model.received.length === 2 &&
        model.received[0]?.key === testToken &&
        model.received[1]?.bearer === `Bearer ${testToken}`,
      "host received incorrect credentials",
    );
    await checked(box, ["git", "clone", "--quiet", remote.href, "work"]);
    expect(await checked(box, ["git", "-C", "work", "rev-parse", "HEAD"])).toBe(repo.baseSha);
    await checked(box, ["git", "-C", "work", "push", "origin", `HEAD:${ref}`]);
    expect(await repo.refSha(ref)).toBe(repo.baseSha);

    await checked(box, [
      "python3",
      "-c",
      `
import errno,http.client,os,socket,stat,sys
model,denied,peer,bridge = sys.argv[1:]
assert socket.gethostbyname("host.docker.internal") == "127.0.0.1"
assert len(open("/proc/net/route").read().splitlines()) == 1
for ip in (peer,bridge,"192.0.2.1"):
    try: socket.create_connection((ip,int(denied)),2)
    except OSError as e: assert e.errno == errno.ENETUNREACH
    else: raise AssertionError("unexpected outbound route")
try: socket.create_connection(("host.docker.internal",int(denied)),2)
except ConnectionRefusedError: pass
else: raise AssertionError("unexpected host port")
for headers in ({"Host":"192.0.2.1:"+denied},{"x-api-key":"test-token-client-supplied"}):
    client = http.client.HTTPConnection(model,timeout=5)
    client.request("GET","/",headers=headers)
    res = client.getresponse()
    assert res.status == 403
    client.close()
sockets = list(os.scandir("/run/factory-egress"))
assert len(sockets)==2 and all(stat.S_ISSOCK(s.stat().st_mode) for s in sockets)
`,
      model.host,
      String(denied.port),
      peerIP,
      bridgeIP,
    ]);
    expect(model.received.length).toBe(2);
    expect(denied.received.length).toBe(0);
    const logs = await exec("docker", ["logs", sidecar]);
    for (const output of [
      await docker("inspect", name, sidecar),
      logs.stdout,
      logs.stderr,
      await checked(box, ["env"]),
    ]) {
      assert(!output.includes(testToken), "binding leaked in runtime metadata");
    }
    // docker export covers the root filesystem. The only additional mount we
    // supply is the socket-only volume checked above. Scan on the worker.
    let tail = Buffer.alloc(0);
    for await (const chunk of exchange({ command: "docker", args: ["export", name] })) {
      const data = Buffer.concat([tail, chunk]);
      assert(!data.includes(testToken), "binding leaked in sandbox filesystem");
      tail = data.subarray(-testToken.length);
    }
    await box.destroy();
    expect(await docker("ps", "-aq", "--filter", `label=io.agentrail.scope=${prefix}`)).toBe("");
    expect(
      await docker("volume", "ls", "-q", "--filter", `label=io.agentrail.scope=${prefix}`),
    ).toBe("");
    expect(await docker("network", "ls", "-q", "--filter", `name=${prefix}`)).toBe("");
  }, 480_000);

  it("removes allocations when the workload image fails to start", async () => {
    assert(available, "CI requires a Docker daemon");
    await buildImages();
    const prefix = `sf-p1-30-failure-${randomUUID()}`;
    const host = await modelFixture();
    cleanup.push(host.close);
    // The scratch image has no python3 entrypoint.
    const provider = createDockerProvider({
      image: gatewayImage,
      gatewayImage,
      containerNamePrefix: prefix,
    });
    await expect(
      provider.create({ ttlMs: 60_000, network: { mode: "allowlist", allow: [host.host] } }),
    ).rejects.toMatchObject({ code: "unavailable" });
    const filter = `label=io.agentrail.scope=${prefix}`;
    expect(await docker("ps", "-aq", "--filter", filter)).toBe("");
    expect(await docker("volume", "ls", "-q", "--filter", filter)).toBe("");
  }, 480_000);

  it("reaps the containers and sockets left by a killed worker on the next start", async () => {
    assert(available, "CI requires a Docker daemon");
    await buildImages();
    const prefix = `sf-p1-30-crash-${randomUUID()}`;
    const host = await modelFixture();
    cleanup.push(host.close);
    const provider = createDockerProvider({
      image: runnerImage,
      gatewayImage,
      containerNamePrefix: prefix,
    });
    cleanup.push(() =>
      createDockerProvider({ image: runnerImage, containerNamePrefix: prefix }).list(),
    );
    const worker = fileURLToPath(new URL("./gateway-worker.ts", import.meta.url));
    const result = spawnSync(
      process.execPath,
      [worker, prefix, runnerImage, gatewayImage, host.host],
      { timeout: 120_000 },
    );
    expect(result.signal).toBe("SIGKILL");
    const filter = `label=io.agentrail.scope=${prefix}`;
    expect(
      (await docker("ps", "-aq", "--filter", filter)).split("\n").filter(Boolean),
    ).toHaveLength(2);
    expect(await docker("volume", "ls", "-q", "--filter", filter)).not.toBe("");
    await provider.list();
    expect(await docker("ps", "-aq", "--filter", filter)).toBe("");
    expect(await docker("volume", "ls", "-q", "--filter", filter)).toBe("");
  }, 480_000);
});
