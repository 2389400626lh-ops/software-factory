import type { BlobStore } from "@agentrail/workflow";
import { type AwsCredentials, digest, encodeSegment, signV4 } from "./sigv4.ts";
import { awsHost, endpointTransport, readBounded, type TransportOptions } from "./ssrf.ts";
import type { AssumeRoleInput } from "./sts.ts";
import { child, parseXml } from "./xml.ts";

export type BlobTarget = {
  endpoint: string;
  region: string;
  bucket: string;
  prefix: string;
  authRef: string;
  expectedBucketOwner?: string;
  encryption: { mode: "bucket-default" | "AES256" } | { mode: "aws:kms"; kmsKeyId: string };
};
export interface HostedBlobStore extends BlobStore {
  has(hash: string): Promise<boolean>;
  /** Internal collector. Caller holds the scoped hash fence through physical deletion. */
  remove(hash: string): Promise<void>;
  delete(hash: string): Promise<void>;
}
type Binding =
  | { provider: "s3"; credentials: (ref: string) => Promise<AwsCredentials> }
  | { provider: "r2"; accountId: string; credentials: (ref: string) => Promise<AwsCredentials> }
  | {
      provider: "customer-s3";
      tenantId: string;
      roleArn: string;
      externalId: string;
      assumeRole: (input: AssumeRoleInput) => Promise<AwsCredentials>;
    };

function scopePart(value: string) {
  if (!value || value === "." || value === "..") throw new Error("Invalid blob scope");
  return encodeSegment(value);
}

/** Construct only after authorization with a trusted enrollment binding. No public URL capability. */
export function createHostedBlobStore(
  options: TransportOptions & {
    target: BlobTarget;
    binding: Binding;
    tenantId: string;
    teamId: string;
    maxBytes?: number;
  },
): HostedBlobStore {
  const target = structuredClone(options.target);
  const binding = { ...options.binding };
  const r2 = binding.provider === "r2";
  if (
    !/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(target.bucket) ||
    target.bucket.includes("..") ||
    !target.authRef
  )
    throw new Error("Invalid bucket binding");
  if (
    r2 &&
    (!/^[a-f0-9]{32}$/.test(binding.accountId) ||
      target.region !== "auto" ||
      target.expectedBucketOwner !== undefined ||
      target.encryption.mode !== "bucket-default")
  )
    throw new Error("Unsupported R2 binding");
  if (target.expectedBucketOwner !== undefined && !/^\d{12}$/.test(target.expectedBucketOwner))
    throw new Error("Invalid expected bucket owner");
  if (
    binding.provider === "customer-s3" &&
    (binding.tenantId !== options.tenantId ||
      !target.expectedBucketOwner ||
      !/^arn:aws:iam::\d{12}:role\/[\w+=,.@/-]+$/.test(binding.roleArn) ||
      typeof binding.externalId !== "string" ||
      !/^[\w+=,.@:/-]{2,1224}$/.test(binding.externalId))
  )
    throw new Error("Invalid customer role binding");
  const sse = new Headers();
  switch (target.encryption.mode) {
    case "aws:kms":
      if (!target.encryption.kmsKeyId) throw new Error("Missing SSE KMS key");
      sse.set("x-amz-server-side-encryption-aws-kms-key-id", target.encryption.kmsKeyId);
      sse.set("x-amz-server-side-encryption", "aws:kms");
      break;
    case "AES256":
      sse.set("x-amz-server-side-encryption", "AES256");
      break;
    case "bucket-default":
      break;
    default:
      throw new Error("Invalid bucket encryption");
  }
  const send = endpointTransport(
    target.endpoint,
    r2 ? `${binding.accountId}.r2.cloudflarestorage.com` : awsHost("s3", target.region),
    options,
  );
  const root = target.prefix.replace(/^\/+|\/+$/g, "");
  const parts = root ? root.split("/") : [];
  if (parts.some((part) => !/^[-\w.]+$/.test(part) || part === "." || part === ".."))
    throw new Error("Invalid blob prefix");
  const prefix = [...parts, scopePart(options.tenantId), scopePart(options.teamId), "blobs"].join(
    "/",
  );
  const limit = options.maxBytes ?? 64 * 1024 * 1024;
  if (!Number.isSafeInteger(limit) || limit < 0) throw new Error("Invalid blob size limit");
  function objectKey(hash: string) {
    if (!/^sha256:[a-f0-9]{64}$/.test(hash)) throw new Error("Invalid blob digest");
    return `${prefix}/${hash.slice(7)}`;
  }
  async function request(
    method: string,
    key: string,
    query?: URLSearchParams,
    body?: Buffer<ArrayBuffer>,
    headers = new Headers(),
  ) {
    const url = new URL(target.endpoint);
    url.pathname = [target.bucket, ...key.split("/")].map(encodeSegment).join("/");
    if (query) url.search = query.toString();
    if (target.expectedBucketOwner)
      headers.set("x-amz-expected-bucket-owner", target.expectedBucketOwner);
    const credentials =
      binding.provider === "customer-s3"
        ? await binding.assumeRole({
            authRef: target.authRef,
            roleArn: binding.roleArn,
            externalId: binding.externalId,
            bucket: target.bucket,
            prefix,
            ...(target.encryption.mode === "aws:kms" && {
              kmsKeyArn: target.encryption.kmsKeyId,
              bucketRegion: target.region,
            }),
          })
        : await binding.credentials(target.authRef);
    if (binding.provider === "customer-s3" && !credentials.sessionToken)
      throw new Error("Expected temporary role credentials");
    if (body) headers.set("content-length", String(body.byteLength));
    const signed = signV4({
      method,
      url,
      headers,
      payload: body ?? "",
      region: target.region,
      service: "s3",
      credentials,
    });
    return send(url, { method, headers: signed, ...(body && { body }) });
  }
  async function status(res: Response, allowed: number[]) {
    await res.body?.cancel();
    if (!allowed.includes(res.status)) throw new Error(`S3 request failed (${res.status})`);
  }
  // S3 may conceal missing keys with 403 when ListBucket is prefix-conditional.
  // A separate signed listing can confirm absence without masking an owner or IAM denial.
  async function absent(res: Response, key: string) {
    if (res.status === 404) {
      await res.body?.cancel();
      return true;
    }
    if (res.status !== 403 || r2) return false;
    await res.body?.cancel();
    const query = new URLSearchParams({ "list-type": "2", prefix: key, "max-keys": "1" });
    const listed = await request("GET", "", query);
    if (listed.status !== 200) await status(listed, []);
    const page = parseXml(await readBounded(listed, 65536), "ListBucketResult");
    if (child(page, "Prefix").text !== key) throw new Error("Unexpected S3 listing prefix");
    if (
      page.children.some((entry) => entry.name === "Contents" && child(entry, "Key").text === key)
    )
      throw new Error("S3 request failed (403)");
    return true;
  }
  async function get(hash: string) {
    const key = objectKey(hash);
    const res = await request("GET", key);
    if (await absent(res, key)) return null;
    if (res.status !== 200) await status(res, []);
    const content = await readBounded(res, limit);
    if (`sha256:${digest(content)}` !== hash) throw new Error("Blob digest mismatch");
    return { content, mediaType: res.headers.get("content-type") ?? "application/octet-stream" };
  }
  async function remove(hash: string) {
    const key = objectKey(hash);
    if (r2) {
      await status(await request("DELETE", key), [200, 204, 404]);
      return;
    }
    // S3 lists the null version for unversioned objects too. Repeat the first page after
    // deleting it so retries can resume after any version or delete marker.
    for (;;) {
      const query = new URLSearchParams({ versions: "", prefix: key, "max-keys": "100" });
      const res = await request("GET", "", query);
      if (res.status === 404) {
        await res.body?.cancel();
        return;
      }
      if (res.status !== 200) await status(res, []);
      const page = parseXml(await readBounded(res, 1024 * 1024), "ListVersionsResult");
      const truncated = child(page, "IsTruncated").text;
      if (truncated !== "true" && truncated !== "false")
        throw new Error("Invalid S3 version listing");
      let removed = 0;
      for (const entry of page.children.filter(
        (n) => n.name === "Version" || n.name === "DeleteMarker",
      )) {
        if (child(entry, "Key").text !== key) continue;
        const versionId = child(entry, "VersionId").text;
        if (!versionId) throw new Error("Missing object version");
        await status(
          await request("DELETE", key, new URLSearchParams({ versionId })),
          [200, 204, 404],
        );
        removed++;
      }
      // Exact key sorts before any longer key with the same prefix.
      if (!removed || truncated === "false") return;
    }
  }
  return {
    get,
    remove,
    delete: remove,
    async has(hash) {
      const key = objectKey(hash);
      const res = await request("HEAD", key);
      if (await absent(res, key)) return false;
      await status(res, [200]);
      return true;
    },
    async put(content, mediaType) {
      if ((typeof content === "string" ? Buffer.byteLength(content) : content.byteLength) > limit)
        throw new Error("Blob exceeds size limit");
      const body =
        typeof content === "string" ? Buffer.from(content, "utf8") : Buffer.from(content);
      const hash = `sha256:${digest(body)}`;
      const headers = new Headers(sse);
      headers.set("content-type", mediaType);
      headers.set("if-none-match", "*");
      await status(
        await request("PUT", objectKey(hash), undefined, body, headers),
        [200, 201, 204, 412],
      );
      if (!(await get(hash))) throw new Error("Missing uploaded blob");
      return hash;
    },
  };
}
