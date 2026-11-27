import { generateKeyPairSync } from "node:crypto";
import { chmod, mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import {
  deviceFingerprint,
  deviceKey,
  deviceVerifier,
  LEASE_HEADER,
  NODE_HEADER,
  signDeviceRequest,
} from "../src/index.ts";

it("publishes one complete 0600 Ed25519 key across concurrent first starts", async () => {
  const dir = await mkdtemp(join(tmpdir(), "sf-device-"));
  try {
    const keys = await Promise.all(Array.from({ length: 8 }, () => deviceKey(dir)));
    expect(new Set(keys.map(deviceFingerprint)).size).toBe(1);
    const path = join(dir, "device-key.pem");
    expect((await stat(path)).mode & 0o777).toBe(0o600);
    await chmod(path, 0o644);
    await expect(deviceKey(dir)).rejects.toThrow("0600");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

it("binds every signed field, expires timestamps, and rejects a replay even across listener restarts", () => {
  let now = 1_000_000;
  const key = generateKeyPairSync("ed25519").privateKey;
  const verifier = deviceVerifier(() => now);
  const req = {
    method: "POST",
    path: "/sync/v1/worker/claim?a=b",
    body: Buffer.from([0, 253]),
    signal: new AbortController().signal,
  } as const;
  const headers = signDeviceRequest(key, "laptop", verifier.challenge, req, now);
  const signed = { ...req, headers };
  for (const change of [
    { method: "PUT" },
    { path: `${req.path}c` },
    { body: Buffer.from([0]) },
    { headers: { ...headers, [NODE_HEADER]: "other" } },
    { headers: { ...headers, [LEASE_HEADER]: "other" } },
    { headers: { ...headers, "x-device-time": String(now + 1) } },
  ])
    expect(verifier.verify({ ...signed, ...change })).toBeUndefined();
  expect(deviceVerifier(() => now).verify(signed)).toBeUndefined();
  expect(verifier.verify(signed)?.caller.key).toBe(deviceFingerprint(key));
  expect(verifier.verify(signed)?.acceptNonce()).toBe(true);
  expect(verifier.verify(signed)?.acceptNonce()).toBe(false);
  const fresh = signDeviceRequest(key, "laptop", verifier.challenge, req, now);
  now += 60_001;
  expect(verifier.verify({ ...req, headers: fresh })).toBeUndefined();
});
