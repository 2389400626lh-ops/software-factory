import { createLocalProvider } from "@agentrail/sandbox/local";
import { expect, it } from "vitest";
import { sandboxProcessRunner } from "../src/sandbox-runner.ts";

it("uses sandbox-relative cwd, closed stdin and the complete spawn environment", async () => {
  const sandbox = await createLocalProvider().create({
    ttlMs: 10_000,
    env: { BOX_ONLY: "from provisioning" },
  });
  try {
    await sandbox.files.write("work dir/marker", Buffer.from("workspace\n"));
    const spawned = await sandboxProcessRunner(sandbox).spawn({
      command: "python3",
      args: [
        "-c",
        "import os, sys; print(os.getenv('BOX_ONLY'), os.getenv('HOME'), os.getenv('PROBE')); print(open('marker').read() + sys.stdin.read())",
      ],
      cwd: "work dir",
      env: { PATH: process.env.PATH ?? "/usr/bin:/bin", PROBE: "from spawn" },
      stdin: "prompt ☃",
    });
    if (!spawned.ok) throw new Error(spawned.error.message);
    const { stdout, stderr, exit } = spawned.process;
    async function read(stream: AsyncIterable<Uint8Array>) {
      const chunks: Uint8Array[] = [];
      for await (const chunk of stream) chunks.push(chunk);
      return Buffer.concat(chunks).toString("utf8");
    }
    expect(await Promise.all([read(stdout), read(stderr), exit])).toEqual([
      "None None from spawn\nworkspace\nprompt ☃\n",
      "",
      { code: 0, signal: null },
    ]);
  } finally {
    await sandbox.destroy();
  }
});

it("exchanges multiple stdin frames inside a sandbox and can still signal the command", async () => {
  const box = await createLocalProvider().create({ ttlMs: 10000 });
  try {
    const spawned = await sandboxProcessRunner(box).spawn({
      command: "python3",
      args: ["-u", "-c", "import sys\nfor line in sys.stdin: print(line.rstrip())"],
      cwd: ".",
      env: { PATH: process.env.PATH ?? "" },
      interactiveStdin: true,
    });
    if (!spawned.ok || !spawned.process.writeStdin)
      throw new Error("Missing duplex sandbox transport");
    const proc = spawned.process;
    const output = proc.stdout[Symbol.asyncIterator]();
    let buffered = "";
    async function nextLine(): Promise<string> {
      while (!buffered.includes("\n")) {
        const next = await output.next();
        if (next.done) break;
        buffered += Buffer.from(next.value).toString("utf8");
      }
      const nl = buffered.indexOf("\n");
      const out = nl === -1 ? buffered : buffered.slice(0, nl + 1);
      buffered = nl === -1 ? "" : buffered.slice(nl + 1);
      return out;
    }
    for (const line of ["first", "second ☃"]) {
      await spawned.process.writeStdin(`${line}\n`);
      expect(await nextLine()).toBe(`${line}\n`);
    }
    proc.kill("SIGTERM");
    expect((await proc.exit).code).toBeNull();
  } finally {
    await box.destroy();
  }
});
