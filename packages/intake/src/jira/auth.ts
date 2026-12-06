import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { jwtVerify } from "jose";
import { digest, jsonBody, object } from "../push/signature.ts";

export type JiraBinding = { siteId: string; projectId: string; origin: string };
export type JiraWebhook = { method: string; url: URL; headers: Headers; body: Uint8Array };
export type JiraWebhookAuth = {
  hmacSecret?: string;
  connect?: {
    issuer: string;
    secret: string;
    appBaseUrl: string;
    /** Registered webhook path relative to the Connect app descriptor base URL. */
    webhookPath: string;
  };
};
export type JiraHint = {
  ok: true;
  issueId: string;
  digest: string;
  deliveryId?: string;
  trace?: string;
};
export type JiraWebhookFailure = {
  ok: false;
  code:
    | "missing_signature"
    | "bad_signature"
    | "malformed"
    | "scope_mismatch"
    | "unsupported_event";
};

export function jiraId(value: unknown): string | undefined {
  if (isJiraId(value)) return value;
  if (typeof value === "number" && Number.isSafeInteger(value) && value > 0) return String(value);
}

export function isJiraId(value: unknown): value is string {
  return typeof value === "string" && /^[1-9][0-9]{0,29}$/.test(value);
}

export function jiraOrigin(binding: JiraBinding): URL {
  const origin = new URL(binding.origin);
  if (
    typeof binding.siteId !== "string" ||
    !binding.siteId ||
    !isJiraId(binding.projectId) ||
    origin.protocol !== "https:" ||
    origin.username ||
    origin.password ||
    origin.pathname !== "/" ||
    origin.search ||
    origin.hash
  )
    throw Error("Invalid Jira site or project binding");
  return origin;
}

const encode = (part: string) =>
  encodeURIComponent(part).replace(
    /[!'()*]/g,
    (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`,
  );

/** Connect canonical request for JSON webhooks. JSON bodies are outside the QSH. */
export function connectQsh(method: string, target: URL, appBaseUrl: URL): string {
  const context = appBaseUrl.pathname.replace(/\/$/, "");
  if (
    target.origin !== appBaseUrl.origin ||
    (context && target.pathname !== context && !target.pathname.startsWith(`${context}/`))
  )
    throw Error("Jira webhook is outside the Connect app base URL");
  const path =
    target.pathname.slice(context.length).replace(/\/$/, "").replaceAll("&", "%26") || "/";
  const parameters = new Map<string, string[]>();
  for (const [name, value] of target.searchParams) {
    if (name === "jwt") continue;
    const key = encode(name);
    const values = parameters.get(key) ?? [];
    values.push(encode(value));
    parameters.set(key, values);
  }
  const query = [...parameters.keys()]
    .sort()
    .map((key) => `${key}=${parameters.get(key)?.sort().join(",")}`)
    .join("&");
  return createHash("sha256").update(`${method.toUpperCase()}&${path}&${query}`).digest("hex");
}

function matchesHex(actual: string | null, expected: Uint8Array, prefix = ""): boolean {
  if (!actual?.startsWith(prefix)) return false;
  const hex = actual.slice(prefix.length);
  return /^[0-9a-f]{64}$/i.test(hex) && timingSafeEqual(Buffer.from(hex, "hex"), expected);
}

export function createJiraWebhookVerifier(binding: JiraBinding, auth: JiraWebhookAuth) {
  const origin = jiraOrigin(binding);
  const { siteId, projectId } = binding;
  const { hmacSecret } = auth;
  const connect = auth.connect && { ...auth.connect };
  const appBase = connect && new URL(connect.appBaseUrl);
  if (
    (!hmacSecret && !connect) ||
    (connect &&
      (!connect.secret ||
        !connect.issuer ||
        !appBase ||
        appBase.protocol !== "https:" ||
        appBase.username ||
        appBase.password ||
        appBase.hash ||
        appBase.search ||
        !/^\/(?!\/)[a-zA-Z0-9_./-]+$/.test(connect.webhookPath)))
  )
    throw Error("Invalid Jira webhook credentials or Connect base URL");

  return async (request: JiraWebhook, now = Date.now()): Promise<JiraHint | JiraWebhookFailure> => {
    const { method, headers } = request;
    const target = new URL(request.url);
    if (request.body.byteLength > 10 * 1024 * 1024) return { ok: false, code: "malformed" };
    const body = new Uint8Array(request.body);
    const signature = headers.get("x-hub-signature");
    const authorization = headers.get("authorization");
    const deliveryId = headers.get("x-atlassian-webhook-identifier");
    const trace = headers.get("x-atlassian-webhook-trace");
    if (!signature && !authorization) return { ok: false, code: "missing_signature" };
    const bad = { ok: false, code: "bad_signature" } as const;
    if (method.toUpperCase() !== "POST" || (signature && authorization)) return bad;

    if (signature) {
      if (
        !hmacSecret ||
        !matchesHex(signature, createHmac("sha256", hmacSecret).update(body).digest(), "sha256=")
      )
        return bad;
    } else {
      const token = /^JWT ([\w.-]+)$/i.exec(authorization ?? "")?.[1];
      if (!token || token.length > 8192 || !connect || !appBase || !Number.isFinite(now))
        return bad;
      if (target.pathname !== appBase.pathname.replace(/\/$/, "") + connect.webhookPath) return bad;
      try {
        const { payload } = await jwtVerify(token, new TextEncoder().encode(connect.secret), {
          algorithms: ["HS256"],
          issuer: connect.issuer,
          requiredClaims: ["exp", "qsh"],
          currentDate: new Date(now),
        });
        // Native Connect webhooks may omit aud. The per-installation issuer and secret and
        // pinned app URL still bind the request to this installation and endpoint.
        const audience = payload.aud;
        if (
          audience !== undefined &&
          !(typeof audience === "string"
            ? audience === connect.appBaseUrl
            : Array.isArray(audience) &&
              audience.every((value) => typeof value === "string") &&
              audience.includes(connect.appBaseUrl))
        )
          return bad;
        const hash = connectQsh(method, target, appBase);
        if (typeof payload.qsh !== "string" || !matchesHex(payload.qsh, Buffer.from(hash, "hex")))
          return bad;
      } catch {
        return bad;
      }
    }

    const payload = jsonBody(body);
    const issue = object(payload?.issue);
    const fields = object(issue?.fields);
    const issueId = jiraId(issue?.id);
    if (!issueId) return { ok: false, code: "malformed" };
    if (
      payload?.webhookEvent !== "jira:issue_created" &&
      payload?.webhookEvent !== "jira:issue_updated"
    )
      return { ok: false, code: "unsupported_event" };
    const self = typeof issue?.self === "string" ? URL.parse(issue.self) : undefined;
    if (
      jiraId(object(fields?.project)?.id) !== projectId ||
      (payload?.siteId !== undefined && payload.siteId !== siteId) ||
      (signature && payload?.siteId === undefined && !self) ||
      (issue?.self !== undefined &&
        (!self || self.origin !== origin.origin || self.username || self.password)) ||
      // Connect does not authenticate JSON bytes. Register these two Jira substitutions in the
      // signed webhook URL, and require the hints in the body to agree with them.
      (!signature &&
        (target.searchParams.getAll("issueId").join(",") !== issueId ||
          target.searchParams.getAll("projectId").join(",") !== projectId))
    )
      return { ok: false, code: "scope_mismatch" };
    return {
      ok: true,
      issueId,
      digest: digest(body),
      ...(deliveryId && deliveryId.length <= 256 && { deliveryId }),
      ...(trace && trace.length <= 128 && { trace }),
    };
  };
}
