import { readFileSync } from "node:fs";
import { rootCertificates } from "node:tls";
import { expect, it } from "vitest";
import { parse } from "yaml";
import {
  type DockerGatewayLaunch,
  type GatewayDockerRunner,
  lintGatewayRuntime,
  PINNED_GATEWAY_IMAGE,
  superviseGateway,
} from "../src/index.ts";
import { spikeDeployment } from "./fixtures.ts";

const options = {
  deployment: spikeDeployment,
  hostPort: 59000,
  name: "sf-p2-09-gateway",
  network: "sf-p2-09-net",
  signingKeyFile: "/test/gateway-client.pem",
};

it("uses the same digest pin as the gateway spike", () => {
  const compose = readFileSync(
    new URL("../../../spikes/gateway/docker-compose.yaml", import.meta.url),
    "utf8",
  );
  expect(PINNED_GATEWAY_IMAGE).toBe(parse(compose).services.gateway.image);
});

it("rejects missing SESSION_KEY at the launch boundary", () => {
  expect(lintGatewayRuntime({ image: PINNED_GATEWAY_IMAGE, env: {} })).toEqual({
    ok: false,
    error: { code: "invalid_session_key" },
  });
});

it("rejects a tag-only image and any digest outside the pinned version before calling Docker", async () => {
  const start = () => {
    throw new Error("Docker should be untouched");
  };
  for (const image of [
    PINNED_GATEWAY_IMAGE.split("@")[0] as string,
    `other.example.test/gateway@sha256:${"a".repeat(64)}`,
  ]) {
    const result = await superviseGateway(
      { ...options, image },
      { start, wait: start, remove: start },
      new AbortController().signal,
    );
    expect(result).toEqual({ ok: false, error: { code: "unpinned_image" } });
  }
});

it("restarts an exited container and removes the replacement on cancellation", async () => {
  const controller = new AbortController();
  const lifecycle: string[] = [];
  const launches: DockerGatewayLaunch[] = [];
  const docker: GatewayDockerRunner = {
    async start(launch) {
      launches.push(launch);
      const id = `container-${launches.length}`;
      lifecycle.push(`start ${id}`);
      return id;
    },
    async wait(id, signal) {
      lifecycle.push(`wait ${id}`);
      if (id === "container-2") {
        queueMicrotask(() => controller.abort());
        await new Promise<void>((resolve) =>
          signal.addEventListener("abort", () => resolve(), { once: true }),
        );
      }
    },
    async remove(id) {
      lifecycle.push(`remove ${id}`);
    },
  };

  expect(await superviseGateway(options, docker, controller.signal)).toEqual({
    ok: true,
    value: undefined,
  });
  expect(lifecycle).toEqual([
    "start container-1",
    "wait container-1",
    "remove container-1",
    "start container-2",
    "wait container-2",
    "remove container-2",
  ]);
  expect(launches[0]).toMatchObject({
    image: PINNED_GATEWAY_IMAGE,
    publish: { host: "127.0.0.1", port: 59000, containerPort: 59000 },
    config: { target: "/etc/agentgateway/config.yaml", readOnly: true },
    signingKey: {
      source: options.signingKeyFile,
      target: "/run/sf/gateway-client.pem",
      readOnly: true,
    },
    readOnly: true,
    capDrop: ["ALL"],
    securityOpt: ["no-new-privileges:true"],
  });
  expect(/^[a-f0-9]{64}$/.test(launches[0]?.env.SESSION_KEY ?? "")).toBe(true);
  expect(launches[1]?.env.SESSION_KEY === launches[0]?.env.SESSION_KEY).toBe(true);
});

it("removes a container returned by an in-flight start after cancellation", async () => {
  const controller = new AbortController();
  const removed: string[] = [];
  const result = await superviseGateway(
    options,
    {
      async start() {
        controller.abort();
        return "started";
      },
      async wait() {
        throw new Error("Wait should be skipped");
      },
      async remove(id) {
        removed.push(id);
      },
    },
    controller.signal,
  );
  expect(result).toEqual({ ok: true, value: undefined });
  expect(removed).toEqual(["started"]);
});

it("stops after a bounded number of exits", async () => {
  let removed = 0;
  const result = await superviseGateway(
    options,
    {
      async start() {
        return "crashed";
      },
      async wait() {},
      async remove() {
        removed += 1;
      },
    },
    new AbortController().signal,
  );
  expect(result).toEqual({ ok: false, error: { code: "restart_limit" } });
  expect(removed).toBe(4);
});

it("removes the container and suppresses runner error details when waiting fails", async () => {
  const removed: string[] = [];
  const result = await superviseGateway(
    options,
    {
      async start() {
        return "started";
      },
      async wait() {
        throw new Error("test-token-runner-detail");
      },
      async remove(id) {
        removed.push(id);
      },
    },
    new AbortController().signal,
  );
  expect(result).toEqual({ ok: false, error: { code: "wait_failed" } });
  expect(removed).toEqual(["started"]);
});

it("rejects an ephemeral port before launching", async () => {
  const fail = async () => {
    throw Error("unexpected Docker call");
  };
  expect(
    await superviseGateway(
      { ...options, hostPort: 0 },
      { start: fail, wait: fail, remove: fail },
      new AbortController().signal,
    ),
  ).toMatchObject({ ok: false, error: { code: "invalid_launch" } });
});
it("resets the restart budget after a minute of uptime", async () => {
  const controller = new AbortController();
  let clock = 0,
    starts = 0;
  const result = await superviseGateway(
    options,
    {
      async start() {
        return String(++starts);
      },
      async wait(id) {
        if (id === "4") clock += 60000;
        if (id === "5") controller.abort();
      },
      async remove() {},
    },
    controller.signal,
    () => clock,
  );
  expect(result.ok).toBe(true);
  expect(starts).toBe(5);
});

it("passes validated CA contents to the Docker runner as a read-only mount", async () => {
  const caBundlePem = rootCertificates[0];
  if (!caBundlePem) throw Error("Missing CA fixture");
  const controller = new AbortController();
  const launches: DockerGatewayLaunch[] = [];
  expect(
    await superviseGateway(
      {
        ...options,
        deployment: {
          ...spikeDeployment,
          upstreams: spikeDeployment.upstreams.map((upstream) =>
            upstream.server === "tracker"
              ? { ...upstream, endpoint: "https://tracker.example.test/mcp", caBundlePem }
              : upstream,
          ),
        },
      },
      {
        async start(launch) {
          launches.push(launch);
          controller.abort();
          return "test-container";
        },
        async wait() {
          throw Error("Expected cancellation");
        },
        async remove() {},
      },
      controller.signal,
    ),
  ).toEqual({ ok: true, value: undefined });
  expect(launches[0]?.caBundles).toEqual([
    { contents: caBundlePem, target: "/run/sf/mcp-ca-tracker.pem", readOnly: true },
  ]);
});
