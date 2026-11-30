import { type AwsCredentials, signV4 } from "./sigv4.ts";
import { awsHost, endpointTransport, readBounded, type TransportOptions } from "./ssrf.ts";
import { child, parseXml } from "./xml.ts";

export interface AssumeRoleInput {
  authRef: string;
  roleArn: string;
  externalId: string;
  bucket: string;
  prefix: string;
  kmsKeyArn?: string;
  bucketRegion?: string;
}

/** Source credentials and the tenant ExternalId come from the trusted enrollment/control plane. */
export function createStsAssumer(
  options: TransportOptions & {
    region: string;
    endpoint?: string;
    credentials: (authRef: string) => Promise<AwsCredentials>;
  },
) {
  const host = awsHost("sts", options.region);
  const url = new URL(options.endpoint ?? `https://${host}`);
  const send = endpointTransport(options.endpoint ?? url.origin, host, options);
  return async (input: AssumeRoleInput): Promise<AwsCredentials> => {
    const resource = `arn:aws:s3:::${input.bucket}`;
    if (
      input.kmsKeyArn !== undefined &&
      !/^arn:aws:kms:[a-z0-9-]+:\d{12}:key\/[a-zA-Z0-9-]+$/.test(input.kmsKeyArn)
    )
      throw new Error("Customer SSE requires an immutable KMS key ARN");
    const policy = {
      Version: "2012-10-17",
      Statement: [
        {
          Effect: "Allow",
          Action: ["s3:GetObject", "s3:PutObject", "s3:DeleteObject", "s3:DeleteObjectVersion"],
          Resource: `${resource}/${input.prefix}/*`,
        },
        {
          Effect: "Allow",
          Action: ["s3:ListBucket", "s3:ListBucketVersions"],
          Resource: resource,
          Condition: { StringLike: { "s3:prefix": `${input.prefix}/*` } },
        },
        ...(input.kmsKeyArn
          ? [
              {
                Effect: "Allow",
                Action: ["kms:GenerateDataKey", "kms:Decrypt"],
                Resource: input.kmsKeyArn,
                Condition: {
                  StringEquals: {
                    "kms:ViaService": awsHost("s3", input.bucketRegion ?? options.region),
                  },
                },
              },
            ]
          : []),
      ],
    };
    const body = new URLSearchParams({
      Action: "AssumeRole",
      Version: "2011-06-15",
      RoleArn: input.roleArn,
      ExternalId: input.externalId,
      RoleSessionName: "agentrail-blobs",
      Policy: JSON.stringify(policy),
    }).toString();
    const headers = signV4({
      method: "POST",
      url,
      payload: body,
      region: options.region,
      service: "sts",
      credentials: await options.credentials(input.authRef),
      headers: {
        "content-length": String(Buffer.byteLength(body)),
        "content-type": "application/x-www-form-urlencoded",
      },
    });
    const res = await send(url, { method: "POST", headers, body });
    if (!res.ok) {
      await res.body?.cancel();
      throw new Error(`STS AssumeRole failed (${res.status})`);
    }
    const creds = child(
      child(parseXml(await readBounded(res, 65536), "AssumeRoleResponse"), "AssumeRoleResult"),
      "Credentials",
    );
    const result = {
      accessKeyId: child(creds, "AccessKeyId").text,
      secretAccessKey: child(creds, "SecretAccessKey").text,
      sessionToken: child(creds, "SessionToken").text,
    };
    if (!result.accessKeyId || !result.secretAccessKey || !result.sessionToken)
      throw new Error("Incomplete STS credentials");
    return result;
  };
}
