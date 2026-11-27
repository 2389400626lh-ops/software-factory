import { generateKeyPairSync } from "node:crypto";
import { chmod, mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import {
  deviceFingerprint,
  deviceKey,
  deviceVerifier,
  httpsAuthenticator,
  LEASE_HEADER,
  NODE_HEADER,
  type PeerIdentity,
  reauthenticateWith,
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

it("rechecks an HTTPS worker's directory grant using its verified node and key", async () => {
  const peer: PeerIdentity = {
    transport: "https",
    node: "laptop",
    key: deviceFingerprint(generateKeyPairSync("ed25519").privateKey),
    roles: ["worker"],
    pools: ["old"],
  };
  let active = true;
  const again = reauthenticateWith(
    httpsAuthenticator({
      async grant({ node, key }) {
        if (active && node === peer.node && key === peer.key)
          return { role: "worker", pools: ["current"] };
      },
    }),
  );
  const call = { declaredNode: "unverified", remoteAddr: "" };
  expect(await again(peer, call)).toMatchObject({
    ok: true,
    value: { transport: "https", node: peer.node, key: peer.key, pools: ["current"] },
  });
  active = false;
  expect(await again(peer, call)).toMatchObject({ ok: false, error: { code: "forbidden" } });
});

it("isolates nonce quotas and frees slots when the wall clock moves backward", () => {
  let wall = 1_000_000;
  let elapsed = 0;
  const verifier = deviceVerifier(
    () => wall,
    () => elapsed,
  );
  const noisy = generateKeyPairSync("ed25519").privateKey;
  const quiet = generateKeyPairSync("ed25519").privateKey;
  const req = {
    method: "GET",
    path: "/sync/v1/hello",
    body: Buffer.alloc(0),
    signal: new AbortController().signal,
  } as const;
  const signed = (key: typeof noisy, node: string) => ({
    ...req,
    headers: signDeviceRequest(key, node, verifier.challenge, req, wall),
  });
  const accept = (request: ReturnType<typeof signed>) => verifier.verify(request)?.acceptNonce();
  const first = signed(noisy, "noisy");
  expect(accept(first)).toBe(true);
  for (let i = 1; i < 4096; i++) {
    if (!accept(signed(noisy, "noisy"))) throw new Error("nonce quota filled too early");
  }
  expect(accept(signed(noisy, "noisy"))).toBe(false);
  expect(accept(signed(quiet, "quiet"))).toBe(true);

  // Two minutes elapsed, but wall time is still close to the original signed timestamp.
  elapsed += 60_000;
  wall += 60_000;
  expect(accept(signed(quiet, "quiet"))).toBe(true);
  elapsed += 60_001;
  wall -= 10_000;
  expect(accept(first)).toBeUndefined();
  wall += 20_000;
  expect(accept(signed(noisy, "noisy"))).toBe(true);
}, 15_000);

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
