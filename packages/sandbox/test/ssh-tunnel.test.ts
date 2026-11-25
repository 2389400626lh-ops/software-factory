import { spawn } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import { createSshProvider, openSshReverseTunnel, type SshOptions } from "@agentrail/sandbox/ssh";
import { expect, it } from "vitest";

function sshOptions(): SshOptions {
  const { SANDBOX_SSH_IDENTITY_FILE: identityFile, SANDBOX_SSH_KNOWN_HOSTS: knownHostsFile } =
    process.env;
  const port = Number(process.env.SANDBOX_SSH_PORT);
  if (!identityFile || !knownHostsFile || !port)
    throw new Error("SSH fixture configuration missing");
  return { host: "127.0.0.1", port, user: "sandbox", identityFile, knownHostsFile };
}

const integration = process.env.SANDBOX_REFERENCE_TESTS === "1" ? it : it.skip;
const probe = [
  "python3",
  "-c",
  "import socket, sys; s=socket.create_connection(('127.0.0.1', int(sys.argv[1])), 2); print(s.recv(32).decode(), end='')",
];

async function readPort(ssh: SshOptions, port: number) {
  const box = await createSshProvider(ssh).create({ ttlMs: 60_000 });
  try {
    const process = await box.exec([...probe, String(port)], { timeoutMs: 5000 });
    const stdout = await Array.fromAsync(process.stdout);
    const exited = await process.exit;
    return exited.code === 0 ? Buffer.concat(stdout).toString() : undefined;
  } finally {
    await box.destroy();
  }
}

async function loopbackTarget(text: string) {
  // Leave the connection open to cover forwarding channels still alive at shutdown.
  const server = createServer((socket) => socket.write(text));
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("TCP port unavailable");
  return { server, port: address.port };
}

integration(
  "forwards both ports and removes both listeners on close",
  async () => {
    const ssh = sshOptions();
    const model = await loopbackTarget("model");
    const git = await loopbackTarget("git");
    const extra = await loopbackTarget("extra");
    try {
      const tunnel = await openSshReverseTunnel(
        ssh,
        [model.port, git.port],
        new AbortController().signal,
      );
      try {
        expect(await readPort(ssh, model.port)).toBe("model");
        expect(await readPort(ssh, git.port)).toBe("git");
        await expect(
          openSshReverseTunnel(ssh, [extra.port, git.port], new AbortController().signal),
        ).rejects.toMatchObject({ code: "unavailable" });
        expect(await readPort(ssh, extra.port)).toBeUndefined();
      } finally {
        await tunnel.close();
      }
      expect(await readPort(ssh, model.port)).toBeUndefined();
      expect(await readPort(ssh, git.port)).toBeUndefined();
    } finally {
      model.server.close();
      git.server.close();
      extra.server.close();
    }
  },
  60_000,
);

integration(
  "removes the reverse listener when the worker is killed",
  async () => {
    const ssh = sshOptions();
    const { server, port } = await loopbackTarget("alive");
    const moduleUrl = new URL("../src/ssh.ts", import.meta.url);
    const child = spawn(
      process.execPath,
      [
        "-e",
        `
    const { openSshReverseTunnel } = await import(${JSON.stringify(moduleUrl.href)});
    await openSshReverseTunnel(${JSON.stringify(ssh)}, [${port}], new AbortController().signal);
    process.stdout.write("ready");
  `,
      ],
      { stdio: ["ignore", "pipe", "inherit"] },
    );
    const exited = once(child, "exit");
    try {
      const ready = await Promise.race([
        once(child.stdout, "data").then(([data]) => String(data)),
        exited.then(() => "worker exited"),
      ]);
      expect(ready).toBe("ready");
      const box = await createSshProvider(ssh).create({ ttlMs: 60_000 });
      try {
        const holding = await box.exec(
          [
            "python3",
            "-u",
            "-c",
            "import socket, sys; s=socket.create_connection(('127.0.0.1', int(sys.argv[1])), 2); print(s.recv(32).decode()); s.recv(1)",
            String(port),
          ],
          { timeoutMs: 15_000 },
        );
        const output = holding.stdout[Symbol.asyncIterator]();
        expect(
          Buffer.from((await output.next()).value ?? [])
            .toString()
            .trim(),
        ).toBe("alive");
        child.kill("SIGKILL");
        await exited;
        expect(await holding.exit).toMatchObject({ code: 0, reason: "exit" });

        let leftover: string | undefined;
        for (let i = 0; i < 5; i++) {
          leftover = await readPort(ssh, port);
          if (leftover === undefined) break;
          await delay(100);
        }
        expect(leftover).toBeUndefined();
      } finally {
        await box.destroy();
      }
    } finally {
      child.kill("SIGKILL");
      await exited;
      server.close();
    }
  },
  60_000,
);
