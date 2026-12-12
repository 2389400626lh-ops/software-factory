import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { noCapabilities } from "../src/index.ts";
import { referenceProvider } from "../src/reference.ts";
import { capture, type TransportOptions } from "../src/transport.ts";
import { fileTool } from "../src/workspace-tools.ts";

function frameBuffer(data: Uint8Array): Buffer {
  const head = Buffer.alloc(4);
  head.writeUInt32BE(data.length, 0);
  return Buffer.concat([head, data, Buffer.alloc(4)]);
}

function minimalTar(name: string, content: Uint8Array): Buffer {
  const header = Buffer.alloc(512);
  header.write(name, 0, 100, "utf8");
  header.write("0000644\0", 100, 8, "ascii");
  header.write("0000000\0", 108, 8, "ascii");
  header.write("0000000\0", 116, 8, "ascii");
  header.write(`${content.length.toString(8).padStart(11, "0")}\0`, 124, 12, "ascii");
  header.write("00000000000\0", 136, 12, "ascii");
  header.fill(0x20, 148, 156);
  header[156] = 0x30;
  header.write("ustar\0", 257, 6, "ascii");
  header.write("00", 263, 2, "ascii");
  let sum = 0;
  for (const byte of header) sum += byte;
  header.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148, 8, "ascii");
  const body = Buffer.alloc(Math.ceil(content.length / 512) * 512);
  Buffer.from(content).copy(body);
  // Deliberately smaller than Python tarfile's 10 KiB default buffer (2048 bytes).
  return Buffer.concat([header, body, Buffer.alloc(1024)]);
}

it("times out a transport process that never closes its output", async () => {
  await expect(
    capture(
      { command: process.execPath, args: ["-e", "setInterval(() => {}, 1000)"] },
      undefined,
      Infinity,
      50,
    ),
  ).rejects.toThrow("timed out");
}, 2000);

describe("fileTool framing without stdin EOF", () => {
  it("completes 0-byte and non-empty writes without waiting for stdin EOF", async () => {
    const root = await mkdtemp(join(tmpdir(), "sf-filetool-write-"));
    try {
      for (const [name, payload] of [
        ["empty.txt", Buffer.alloc(0)],
        ["hello.txt", Buffer.from("exact payload\n")],
      ] as const) {
        const child = spawn(
          "python3",
          ["-c", fileTool, root, "write", name, String(payload.length)],
          { stdio: "pipe" },
        );
        try {
          if (payload.length) child.stdin.write(payload);
          // Leave child.stdin open to simulate a container runtime that delays or drops stdin EOF.
          const code = await new Promise<number | null>((resolve, reject) => {
            const timer = setTimeout(() => {
              child.kill("SIGKILL");
              reject(new Error(`fileTool write(${name}) hung waiting for stdin EOF`));
            }, 5_000);
            child.once("exit", (exitCode) => {
              clearTimeout(timer);
              resolve(exitCode);
            });
          });
          expect(code).toBe(0);
          expect(await readFile(join(root, name))).toEqual(payload);
        } finally {
          child.stdin.destroy();
          child.kill("SIGKILL");
        }
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("completes raw and gzipped put-tar streams without waiting for stdin EOF", async () => {
    const root = await mkdtemp(join(tmpdir(), "sf-filetool-tar-"));
    const rawTar = minimalTar("answer.py", Buffer.from("answer = 42\n"));
    const gzTar = gzipSync(rawTar);
    try {
      for (const [dir, archive] of [
        ["raw", rawTar],
        ["gz", gzTar],
      ] as const) {
        const child = spawn("python3", ["-c", fileTool, root, "put-tar", dir], { stdio: "pipe" });
        try {
          child.stdin.write(frameBuffer(archive));
          // Leave child.stdin open: the 0-length end frame must terminate extraction cleanly.
          const code = await new Promise<number | null>((resolve, reject) => {
            const timer = setTimeout(() => {
              child.kill("SIGKILL");
              reject(new Error(`fileTool put-tar(${dir}) hung waiting for stdin EOF`));
            }, 5_000);
            child.once("exit", (exitCode) => {
              clearTimeout(timer);
              resolve(exitCode);
            });
          });
          expect(code).toBe(0);
          expect(await readFile(join(root, dir, "answer.py"), "utf8")).toBe("answer = 42\n");
        } finally {
          child.stdin.destroy();
          child.kill("SIGKILL");
        }
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("rejects truncated write and put-tar streams", async () => {
    const root = await mkdtemp(join(tmpdir(), "sf-filetool-trunc-"));
    try {
      await expect(
        capture(
          { command: "python3", args: ["-c", fileTool, root, "write", "short.txt", "10"] },
          (async function* () {
            yield Buffer.from("1234");
          })(),
        ),
      ).rejects.toThrow("Incomplete file transfer");

      const rawTar = minimalTar("answer.py", Buffer.from("answer = 42\n"));
      const head = Buffer.alloc(4);
      head.writeUInt32BE(rawTar.length, 0);
      await expect(
        capture(
          { command: "python3", args: ["-c", fileTool, root, "put-tar", "trunc"] },
          (async function* () {
            // Omit the 0-length end frame so premature EOF fails closed.
            yield Buffer.concat([head, rawTar]);
          })(),
        ),
      ).rejects.toThrow("Incomplete archive stream");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("transport stdin handling", () => {
  it("fails promptly without waiting for timeout when an input iterable throws", async () => {
    const started = Date.now();
    await expect(
      capture(
        {
          command: "python3",
          args: ["-c", "import sys; sys.stdin.buffer.read()"],
        },
        (async function* () {
          yield Buffer.from("partial");
          throw new Error("boom");
        })(),
        Infinity,
        5_000,
      ),
    ).rejects.toThrow("Sandbox transport operation failed");
    expect(Date.now() - started).toBeLessThan(2_000);
  });

  it("passes stdin=false only for non-stdin file operations and 0-byte writes", async () => {
    const root = await mkdtemp(join(tmpdir(), "sf-ref-stdin-"));
    const recorded: Array<{ op: string; stdin: boolean | undefined }> = [];
    const provider = referenceProvider({
      id: "test",
      isolation: "direct",
      capabilities: noCapabilities,
      async provision() {
        return {
          root,
          invoke: ([command, ...args], options?: TransportOptions) => {
            if (args[2] === root && typeof args[3] === "string") {
              recorded.push({ op: args[3], stdin: options?.stdin });
            }
            if (command === undefined) throw new Error("Missing command");
            return { command, args, env: { PATH: process.env.PATH } };
          },
          async destroy() {},
        };
      },
    });
    const box = await provider.create({ ttlMs: 30_000 });
    try {
      await box.files.write("empty", new Uint8Array());
      await box.files.write("data", Buffer.from("abc"));
      expect(Buffer.from(await box.files.read("empty"))).toEqual(Buffer.alloc(0));
      expect(Buffer.from(await box.files.read("data")).toString()).toBe("abc");
      expect(await box.files.list(".")).toEqual(["data", "empty"]);
      await box.files.putTar("copy", box.files.getTar("."));
      expect(Buffer.from(await box.files.read("copy/data")).toString()).toBe("abc");

      expect(recorded).toEqual([
        { op: "write", stdin: false },
        { op: "write", stdin: true },
        { op: "read", stdin: false },
        { op: "read", stdin: false },
        { op: "list", stdin: false },
        { op: "put-tar", stdin: true },
        { op: "get-tar", stdin: false },
        { op: "read", stdin: false },
      ]);
    } finally {
      await box.destroy();
      await rm(root, { recursive: true, force: true });
    }
  });
});
