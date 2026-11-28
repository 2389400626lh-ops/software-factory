import { lstat } from "node:fs/promises";
import { noCapabilities } from "@agentrail/sandbox";
import { createSshProvider } from "@agentrail/sandbox/ssh";
import { sandboxConformance } from "@agentrail/sandbox/testkit";
import { describe, expect, it } from "vitest";
import { previewBytes } from "./preview-fixture.ts";

function provider() {
  const { SANDBOX_SSH_IDENTITY_FILE: identityFile, SANDBOX_SSH_KNOWN_HOSTS: knownHostsFile } =
    process.env;
  if (!identityFile || !knownHostsFile) throw new Error("SSH fixture paths are missing");
  return createSshProvider({
    host: "127.0.0.1",
    port: Number(process.env.SANDBOX_SSH_PORT ?? 57122),
    user: "sandbox",
    identityFile,
    knownHostsFile,
  });
}

sandboxConformance({ describe, it }, "SSH", provider, {
  capabilities: { ...noCapabilities, exposedPorts: true },
  capabilityChecks: {
    exposedPorts: {
      async verify(box) {
        await expect(box.expose(38101)).rejects.toMatchObject({ code: "invalid" });
      },
    },
  },
  ...(process.env.SANDBOX_REFERENCE_TESTS === "1" ? {} : { skip: "run fixtures/check.sh" }),
});

(process.env.SF_P2_41_SSH_PREVIEW === "1" ? it : it.skip)(
  "relays a loopback SSH preview on a private socket and removes it on destroy",
  async () => {
    const box = await provider().create({ ttlMs: 60_000, ports: [38101] });
    let path: string | undefined;
    try {
      const url = await previewBytes(box, 38101);
      expect(url.protocol).toBe("unix:");
      path = url.pathname;
    } finally {
      await box.destroy();
    }
    if (path) await expect(lstat(path)).rejects.toMatchObject({ code: "ENOENT" });
  },
  60_000,
);
