import { lstat } from "node:fs/promises";
import { createConnection } from "node:net";
import { dirname } from "node:path";
import { noCapabilities } from "@agentrail/sandbox";
import { createSshProvider } from "@agentrail/sandbox/ssh";
import { sandboxConformance } from "@agentrail/sandbox/testkit";
import { describe, expect, it } from "vitest";

const previewPort = 38101; // The SSH fixture allowlists this loopback destination.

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
        await expect(box.expose(previewPort)).rejects.toMatchObject({ code: "invalid" });
      },
    },
  },
  ...(process.env.SANDBOX_REFERENCE_TESTS === "1" ? {} : { skip: "run fixtures/check.sh" }),
});

(process.env.SF_P2_41_SSH_PREVIEW === "1" ? it : it.skip)(
  "relays a loopback SSH preview on a private socket and removes it on destroy",
  async () => {
    const box = await provider().create({ ttlMs: 60_000, ports: [previewPort] });
    let path: string;
    try {
      const server = await box.exec(
        [
          "python3",
          "-u",
          "-c",
          `
# Synthetic listener for ADR-0020 §2 SSH previews.
import socket, sys
with socket.socket() as listener:
    # Vitest and Bun bind the same port in the same fixture.
    listener.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    listener.bind(("127.0.0.1", int(sys.argv[1])))
    listener.listen()
    print("ready")
    connection, _ = listener.accept()
    with connection:
        connection.sendall(b"preview bytes")
`,
          String(previewPort),
        ],
        { timeoutMs: 20_000 },
      );
      const stdout = server.stdout[Symbol.asyncIterator]();
      expect(Buffer.from((await stdout.next()).value ?? []).toString()).toContain("ready");

      const url = await box.expose(previewPort);
      expect(url.protocol).toBe("unix:");
      path = decodeURIComponent(url.pathname);
      expect((await lstat(path)).isSocket()).toBe(true);
      expect((await lstat(dirname(path))).mode & 0o777).toBe(0o700);

      const connection = createConnection(path);
      connection.setTimeout(10_000, () => {
        connection.destroy(new Error("Timed out reading from the SSH preview socket"));
      });
      const chunks: Buffer[] = [];
      try {
        for await (const chunk of connection) chunks.push(Buffer.from(chunk));
      } finally {
        connection.destroy();
      }
      expect(Buffer.concat(chunks).toString(), "SSH preview socket response").toBe("preview bytes");
      expect(await server.exit).toMatchObject({ code: 0 });
    } finally {
      await box.destroy();
    }
    await expect(lstat(path)).rejects.toMatchObject({ code: "ENOENT" });
  },
  60_000,
);
