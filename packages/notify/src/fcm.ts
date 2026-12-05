import { createPrivateKey, sign } from "node:crypto";
import { MOBILE_PUSH_ALERT_TEXT, parseOpaqueMobilePushPayload } from "@agentrail/contracts";
import { outboundTransport } from "@agentrail/net/outbound-transport";
import type { NotificationTransport } from "./contract.ts";
import { postWithBody, record, successful } from "./http.ts";
import type { MobilePushDriver, MobilePushResult } from "./mobile-push.ts";

type Grant = { accessToken: string; expires: number };
type GrantResult = Grant | Extract<MobilePushResult, { ok: false }>;
export function createFcmDriver(options: {
  privateKey: string;
  clientEmail: string;
  projectId: string;
  transport?: NotificationTransport;
  testTokenUri?: string;
  testOrigin?: string;
  now?: () => number;
}): MobilePushDriver {
  const key = createPrivateKey(options.privateKey);
  if (key.asymmetricKeyType !== "rsa") throw new TypeError("Expected RSA service account key");
  const transport = options.transport ?? outboundTransport;
  const tokenUri = new URL(options.testTokenUri ?? "https://oauth2.googleapis.com/token");
  const endpoint = new URL(
    `/v1/projects/${encodeURIComponent(options.projectId)}/messages:send`,
    options.testOrigin ?? "https://fcm.googleapis.com",
  );
  const now = options.now ?? Date.now;
  let cached: Grant | undefined;
  let pending: Promise<GrantResult> | undefined;

  async function exchange(): Promise<GrantResult> {
    const iat = Math.floor(now() / 1000);
    const input = [
      { alg: "RS256", typ: "JWT" },
      {
        iss: options.clientEmail,
        scope: "https://www.googleapis.com/auth/firebase.messaging",
        aud: tokenUri.href,
        iat,
        exp: iat + 3600,
      },
    ]
      .map((value) => Buffer.from(JSON.stringify(value)).toString("base64url"))
      .join(".");
    const assertion = `${input}.${sign("sha256", Buffer.from(input), key).toString("base64url")}`;
    const { status, json } = await postWithBody(
      transport,
      tokenUri,
      { "content-type": "application/x-www-form-urlencoded" },
      new URLSearchParams({
        grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
        assertion,
      }).toString(),
    );
    const { access_token, expires_in } = record(json);
    if (
      !successful(status) ||
      typeof access_token !== "string" ||
      !access_token ||
      typeof expires_in !== "number" ||
      !Number.isFinite(expires_in) ||
      expires_in <= 0
    )
      return {
        ok: false,
        error: { code: "fcm_oauth", status },
        retryable: status === 429 || status >= 500,
      };
    cached = { accessToken: access_token, expires: (iat + expires_in) * 1000 };
    return cached;
  }

  function getGrant() {
    if (cached && now() < cached.expires - 60_000) return cached;
    pending ??= exchange().finally(() => {
      pending = undefined;
    });
    return pending;
  }

  return {
    async send(device, input, signal) {
      const payload = parseOpaqueMobilePushPayload(input);
      const data = JSON.stringify(payload);
      if (!payload || Buffer.byteLength(data) > 1024)
        return { ok: false, error: { code: "invalid_mobile_payload" }, retryable: false };
      try {
        signal?.throwIfAborted();
        const grant = await getGrant();
        if (!("accessToken" in grant)) return grant;
        const { status, json } = await postWithBody(
          transport,
          endpoint,
          { authorization: `Bearer ${grant.accessToken}`, "content-type": "application/json" },
          JSON.stringify({
            message: {
              token: device.token,
              notification: MOBILE_PUSH_ALERT_TEXT[payload.kind],
              data: { payload: data },
              android: { priority: "HIGH" },
            },
          }),
          signal,
        );
        if (successful(status)) return { ok: true };
        if (status === 401 && grant === cached) cached = undefined;
        const error = record(record(json).error);
        const unregistered =
          (Array.isArray(error.details) &&
            error.details.some((detail) => record(detail).errorCode === "UNREGISTERED")) ||
          (status === 404 && error.status === "UNREGISTERED");
        const retryable = status === 429 || status >= 500;
        const pruneToken = status >= 400 && status < 500 && !retryable && unregistered;
        return { ok: false, error: { code: "fcm_http", status }, retryable, pruneToken };
      } catch {
        return { ok: false, error: { code: "fcm_transport" }, retryable: !signal?.aborted };
      }
    },
  };
}
