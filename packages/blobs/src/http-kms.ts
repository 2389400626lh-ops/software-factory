import { contextAad, type KeyContext, type KeyPolicy, kmsProvider } from "./kms.ts";
import { type AwsCredentials, signV4 } from "./sigv4.ts";
import { awsHost, endpointTransport, readBounded, type TransportOptions } from "./ssrf.ts";

const base64 = (bytes: Uint8Array) => Buffer.from(bytes).toString("base64");
function binary(value: unknown) {
  if (typeof value !== "string" || !value) throw new Error("Incomplete KMS response");
  const bytes = Buffer.from(value, "base64");
  if (base64(bytes) !== value) throw new Error("Invalid KMS binary field");
  return bytes;
}
async function response(res: Response) {
  if (!res.ok) {
    await res.body?.cancel();
    throw new Error(`KMS request failed (${res.status})`);
  }
  const bytes = await readBounded(res, 65536);
  try {
    return JSON.parse(bytes.toString("utf8"));
  } catch {
    throw new Error("Invalid KMS response");
  } finally {
    bytes.fill(0);
  }
}

/** Policy versions are immutable KMS key ARNs. Decrypt explicitly pins KeyId. */
export function createHttpKmsProvider(
  options: TransportOptions & {
    region: string;
    endpoint: string;
    credentials: () => Promise<AwsCredentials>;
    policy: KeyPolicy;
  },
) {
  const url = new URL(options.endpoint);
  const send = endpointTransport(options.endpoint, awsHost("kms", options.region), options);
  async function rpc(
    action: string,
    ctx: KeyContext,
    version: string,
    fields: Record<string, string>,
  ) {
    const body = JSON.stringify({
      KeyId: version,
      EncryptionContext: {
        tenantId: ctx.tenantId,
        teamId: ctx.teamId,
        purpose: ctx.purpose,
        keyId: ctx.keyId,
        revision: String(ctx.revision),
      },
      ...fields,
    });
    const headers = signV4({
      method: "POST",
      url,
      payload: body,
      region: options.region,
      service: "kms",
      credentials: await options.credentials(),
      headers: {
        "content-length": String(Buffer.byteLength(body)),
        "content-type": "application/x-amz-json-1.1",
        "x-amz-target": `TrentService.${action}`,
      },
    });
    const result = await response(await send(url, { method: "POST", body, headers }));
    if (result.KeyId !== version) throw new Error("Unexpected KMS response key");
    return result;
  }
  return kmsProvider(options.policy, {
    async generate(ctx, version) {
      const row = await rpc("GenerateDataKey", ctx, version, { KeySpec: "AES_256" });
      return {
        wrapped: { kekVersion: version, bytes: binary(row.CiphertextBlob) },
        plaintext: binary(row.Plaintext),
      };
    },
    async encrypt(ctx, version, bytes) {
      return binary(
        (await rpc("Encrypt", ctx, version, { Plaintext: base64(bytes) })).CiphertextBlob,
      );
    },
    async decrypt(ctx, { bytes, kekVersion }) {
      return binary(
        (await rpc("Decrypt", ctx, kekVersion, { CiphertextBlob: base64(bytes) })).Plaintext,
      );
    },
  });
}

export function createCloudKmsProvider(
  options: TransportOptions & {
    endpoint?: string;
    accessToken: () => Promise<string>;
    policy: KeyPolicy;
  },
) {
  const host = "cloudkms.googleapis.com";
  const endpoint = options.endpoint ?? `https://${host}`;
  const send = endpointTransport(endpoint, host, options);
  async function rpc(
    action: "encrypt" | "decrypt",
    ctx: KeyContext,
    version: string,
    bytes: Uint8Array,
  ) {
    const match =
      /^(projects\/[\w-]+\/locations\/[\w-]+\/keyRings\/[\w-]+\/cryptoKeys\/[\w-]+)\/cryptoKeyVersions\/[1-9]\d*$/.exec(
        version,
      );
    if (!match) throw new Error("Invalid Cloud KMS key version");
    const url = new URL(`/v1/${action === "encrypt" ? version : match[1]}:${action}`, endpoint);
    const body = JSON.stringify({
      additionalAuthenticatedData: base64(
        Buffer.concat([contextAad(ctx), Buffer.from(`\0${version}`)]),
      ),
      [action === "encrypt" ? "plaintext" : "ciphertext"]: base64(bytes),
    });
    const result = await response(
      await send(url, {
        method: "POST",
        headers: {
          "content-length": String(Buffer.byteLength(body)),
          "content-type": "application/json",
          authorization: `Bearer ${await options.accessToken()}`,
        },
        body,
      }),
    );
    if (action === "encrypt" && result.name !== version)
      throw new Error("Unexpected Cloud KMS key version");
    return binary(action === "encrypt" ? result.ciphertext : result.plaintext);
  }
  return kmsProvider(options.policy, {
    encrypt: (ctx, version, bytes) => rpc("encrypt", ctx, version, bytes),
    decrypt: (ctx, key) => rpc("decrypt", ctx, key.kekVersion, key.bytes),
  });
}
