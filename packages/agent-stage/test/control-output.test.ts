import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { auditOutput, commandControlCapability, controlReceipts } from "../src/control.ts";
import { createSecretGuard } from "../src/secrets.ts";

const signal = new AbortController().signal;
async function* chunks(...parts: string[]) {
  for (const p of parts) yield Buffer.from(p);
}
it("scans across writes and escapes before acknowledging bounded UTF-8 chunks", async () => {
  const guard = createSecretGuard();
  guard.addCredential("test-token-joined");
  const seen: string[] = [];
  await auditOutput(
    chunks("a".repeat(16381), "😀\x1b[31mtest-to", "ken-joined\x1b[0m"),
    guard,
    async (n, text) => {
      expect(n).toBe(seen.length + 1);
      expect(Buffer.byteLength(text)).toBeLessThanOrEqual(16384);
      seen.push(text);
    },
    signal,
  );
  expect(seen.join("")).toBe("a".repeat(16381) + "😀[redacted]");
});
it("suppresses uninspectable and oversized output and solo control", async () => {
  for (const bad of ["\0binary", "x".repeat(1048577)])
    await expect(
      auditOutput(
        chunks(bad),
        createSecretGuard(),
        async () => {
          throw Error("unexpected delivery");
        },
        signal,
      ),
    ).rejects.toThrow(/Uninspectable|limit/);
  expect(commandControlCapability("solo", true)).toEqual({});
});
it("acknowledges a complete line while a command is running and holds multiline credentials until safe", async () => {
  const seen: string[] = [];
  async function* live() {
    yield Buffer.from("first\npart");
    expect(seen).toEqual(["first\n"]);
    yield Buffer.from("ial\n");
  }
  await auditOutput(
    live(),
    createSecretGuard(),
    async (_n, text) => {
      seen.push(text);
    },
    signal,
  );
  expect(seen.join("")).toBe("first\npartial\n");
  const guard = createSecretGuard();
  guard.addCredential("test-token\ncontinued");
  const multiline: string[] = [];
  await auditOutput(
    chunks("test-token\n", "continued\n"),
    guard,
    async (_n, text) => {
      multiline.push(text);
    },
    signal,
  );
  expect(multiline.join("")).toBe("[redacted]\n");
});

it("reserves execution once across competing workers and a worker restart", async () => {
  const dir = await mkdtemp(join(tmpdir(), "sf-p3-21-receipts-"));
  try {
    const ref = { leaseId: "lease", controlId: "control" };
    const reserve = controlReceipts(dir);
    expect((await Promise.all([reserve(ref, 1), reserve(ref, 1)])).sort()).toEqual([false, true]);
    expect(await controlReceipts(dir)(ref, 1)).toBe(false);
    expect(await reserve(ref, 2)).toBe(true);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
