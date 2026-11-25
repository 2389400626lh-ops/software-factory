import assert from "node:assert/strict";
import { createDockerProvider, dockerCapabilities } from "@agentrail/sandbox/docker";
import { sandboxConformance } from "@agentrail/sandbox/testkit";
import { describe, it } from "vitest";

async function drain(stream: AsyncIterable<Uint8Array>) {
  for await (const _chunk of stream) {
    // The probe reports via its exit status.
  }
}

sandboxConformance(
  { describe, it },
  "Docker",
  () =>
    createDockerProvider({
      image: "sf-p0-17-reference:local",
      containerNamePrefix: "sf-p1-f2-sandbox",
    }),
  {
    ...(process.env.SANDBOX_REFERENCE_TESTS === "1" ? {} : { skip: "run fixtures/check.sh" }),
    capabilities: dockerCapabilities,
    capabilityChecks: {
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
