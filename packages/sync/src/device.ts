import {
  createHash,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  type KeyObject,
  randomBytes,
  sign,
  verify,
} from "node:crypto";
import { constants } from "node:fs";
import { link, mkdir, open, rm } from "node:fs/promises";
import { join } from "node:path";
import { isNodeId } from "./codec.ts";
import {
  type InboundPeerRequest,
  LEASE_HEADER,
  MEDIA_TYPE_HEADER,
  NODE_HEADER,
  type PeerRequest,
} from "./contract.ts";

const digest = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const nonce = () => randomBytes(24).toString("base64url");
const publicBytes = (key: KeyObject) => key.export({ format: "der", type: "spki" });
const BODY_DIGEST_HEADER = "x-device-body-sha256";
const bodyDigest = (body?: Uint8Array) => digest(body ?? new Uint8Array());
const NONCES_PER_DEVICE = 4096;
export const deviceFingerprint = (key: KeyObject) =>
  `sha256:${digest(publicBytes(createPublicKey(key)))}`;

/** Publish a complete private key atomically, even when two CLI processes start together. */
export async function deviceKey(stateDir: string): Promise<KeyObject> {
  await mkdir(stateDir, { recursive: true, mode: 0o700 });
  const path = join(stateDir, "device-key.pem");
  async function load() {
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      const stat = await file.stat();
      if (!stat.isFile() || (stat.mode & 0o777) !== 0o600)
        throw new Error("device-key.pem requires mode 0600");
      const key = createPrivateKey(await file.readFile());
      if (key.asymmetricKeyType !== "ed25519") throw new Error("expected an Ed25519 device key");
      return key;
    } finally {
      await file.close();
    }
  }
  try {
    return await load();
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
  }
  const temp = `${path}.${nonce()}`;
  const file = await open(temp, "wx", 0o600);
  try {
    try {
      const { privateKey } = generateKeyPairSync("ed25519");
      await file.writeFile(privateKey.export({ format: "pem", type: "pkcs8" }));
      await file.sync();
    } finally {
      await file.close();
    }
    try {
      await link(temp, path);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
    }
  } finally {
    await rm(temp, { force: true });
  }
  return load();
}

type SignedFields = Pick<InboundPeerRequest, "method" | "path" | "headers">;
/** JSON array framing binds the exact query, binary body and headers that affect worker calls. */
function message(request: SignedFields, challenge: string) {
  const h = request.headers;
  return Buffer.from(
    JSON.stringify([
      "factory-device-v1",
      challenge,
      h[NODE_HEADER],
      request.method,
      request.path,
      h[BODY_DIGEST_HEADER],
      h["x-device-time"],
      h["x-device-nonce"],
      h[LEASE_HEADER] ?? "",
      h[MEDIA_TYPE_HEADER] ?? "",
      h["content-type"] ?? "",
    ]),
  );
}

export function signDeviceRequest(
  key: KeyObject,
  node: string,
  challenge: string,
  request: PeerRequest,
  now = Date.now(),
) {
  const headers: Record<string, string> = Object.fromEntries(
    Object.entries(request.headers ?? {}).map(([k, v]) => [k.toLowerCase(), v]),
  );
  headers[NODE_HEADER] = node;
  headers["x-device-time"] = String(now);
  headers["x-device-nonce"] = nonce();
  headers["x-device-public"] = publicBytes(createPublicKey(key)).toString("base64url");
  headers[BODY_DIGEST_HEADER] = bodyDigest(request.body);
  headers["x-device-signature"] = sign(
    null,
    message({ ...request, headers }, challenge),
    key,
  ).toString("base64url");
  return headers;
}

/** A fresh listener challenge invalidates captured signatures across restarts and coordinators. */
export function deviceVerifier(now = Date.now, monotonic = () => performance.now()) {
  const challenge = nonce();
  const seen = new Map<string, { key: string; until: number }>();
  const counts = new Map<string, number>();
  const window = 60_000;
  let wallOffset = now() - monotonic();
  function clock() {
    const elapsed = monotonic();
    // Once a signature expires, a wall-clock rollback must not make it live again.
    wallOffset = Math.max(wallOffset, now() - elapsed);
    return { current: wallOffset + elapsed, elapsed };
  }

  function verifyHeaders(request: SignedFields) {
    const h = request.headers,
      node = h[NODE_HEADER],
      n = h["x-device-nonce"],
      pub = h["x-device-public"],
      sig = h["x-device-signature"],
      expected = h[BODY_DIGEST_HEADER];
    const at = Number(h["x-device-time"]),
      { current } = clock();
    if (
      !isNodeId(node) ||
      !n ||
      !/^[\w-]{32}$/.test(n) ||
      !pub ||
      !/^[\w-]{59}$/.test(pub) ||
      !sig ||
      !/^[\w-]{86}$/.test(sig) ||
      !expected ||
      !/^[0-9a-f]{64}$/.test(expected) ||
      !Number.isSafeInteger(at) ||
      Math.abs(at - current) > window
    )
      return undefined;
    try {
      const der = Buffer.from(pub, "base64url");
      const key = createPublicKey({ key: der, format: "der", type: "spki" });
      if (
        key.asymmetricKeyType !== "ed25519" ||
        publicBytes(key).toString("base64url") !== pub ||
        !verify(null, message(request, challenge), key, Buffer.from(sig, "base64url"))
      )
        return undefined;
      const caller = {
        transport: "https",
        declaredNode: node,
        key: `sha256:${digest(der)}`,
      } as const;
      // Only admitted devices occupy nonce slots. Joining has its own single-use token.
      return {
        caller,
        matchesBody(body: Uint8Array) {
          return Math.abs(at - clock().current) <= window && expected === bodyDigest(body);
        },
        acceptNonce() {
          const { current, elapsed } = clock();
          if (Math.abs(at - current) > window) return false;
          for (const [id, entry] of seen) {
            if (entry.until >= elapsed) break;
            seen.delete(id);
            const count = counts.get(entry.key) ?? 0;
            if (count <= 1) counts.delete(entry.key);
            else counts.set(entry.key, count - 1);
          }
          const id = `${caller.key}.${n}`;
          const count = counts.get(caller.key) ?? 0;
          if (seen.has(id) || count >= NONCES_PER_DEVICE) return false;
          seen.set(id, { key: caller.key, until: elapsed + 2 * window });
          counts.set(caller.key, count + 1);
          return true;
        },
      };
    } catch {
      return undefined;
    }
  }
  return {
    challenge,
    verifyHeaders,
    verify(request: InboundPeerRequest) {
      const signed = verifyHeaders(request);
      if (signed?.matchesBody(request.body))
        return { caller: signed.caller, acceptNonce: signed.acceptNonce };
      return undefined;
    },
  };
}
