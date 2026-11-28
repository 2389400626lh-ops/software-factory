import assert from "node:assert/strict";
import { createDockerProvider, dockerCapabilities } from "@agentrail/sandbox/docker";
import { sandboxConformance } from "@agentrail/sandbox/testkit";
import { afterEach, describe, it } from "vitest";

import {
  buildImages,
  gatewayImage,
  modelFixture,
  runnerImage,
  sendPlaceholder,
  testToken,
} from "./gateway-fixtures.ts";

import { previewBytes } from "./preview-fixture.ts";

let model: Awaited<ReturnType<typeof modelFixture>> | undefined;
afterEach(async () => {
  if (model) await model.close();
  model = undefined;
});

async function drain(stream: AsyncIterable<Uint8Array>) {
  for await (const _chunk of stream) {
    // The probe reports via its exit status.
  }
}

sandboxConformance(
  { describe, it },
  "Docker",
  async () => {
    await buildImages();
    return createDockerProvider({
      image: runnerImage,
      gatewayImage,
      previewGatewayImage: runnerImage,
      containerNamePrefix: "sf-p2-10-conformance",
      resolveSecret: async ({ name, host }) =>
        name === "model" && host === model?.host ? testToken : undefined,
    });
  },
  {
    ...(process.env.SANDBOX_REFERENCE_TESTS === "1" ? {} : { skip: "run fixtures/check.sh" }),
    caseTimeoutMs: 480_000,
    capabilities: { ...dockerCapabilities, secretInjection: true },
    capabilityChecks: {
      exposedPorts: {
        spec: { ports: [38101], network: { mode: "deny-all" } },
        async verify(box) {
          await previewBytes(box, 38101);
        },
      },
      secretInjection: {
        async spec() {
          model = await modelFixture();
          return {
            network: { mode: "allowlist", allow: [model.host] },
            secretBindings: [{ name: "model", host: model.host }],
          };
        },
        async verify(box) {
          assert(model);
          await sendPlaceholder(box, model.host);
          assert(
            model.received.length === 2 &&
              model.received[0]?.key === testToken &&
              model.received[1]?.bearer === `Bearer ${testToken}`,
          );
        },
      },
      egressControl: {
        spec: { network: { mode: "deny-all" } },
        async verify(box) {
          const proc = await box.exec([
            "python3",
            "-c",
            `
import errno, socket

with socket.socket() as client:
    client.settimeout(2)
    try:
        client.connect(("192.0.2.1", 57123))
    except OSError as error:
        assert error.errno == errno.ENETUNREACH
    else:
        raise AssertionError("Deny-all sandbox has an outbound route")
`,
          ]);
          const [exit] = await Promise.all([proc.exit, drain(proc.stdout), drain(proc.stderr)]);
          assert.deepEqual(exit, { code: 0, reason: "exit" });
        },
      },
    },
  },
);
