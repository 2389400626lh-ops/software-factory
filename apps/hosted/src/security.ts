import { createHmac, randomBytes, scryptSync, timingSafeEqual } from "node:crypto";
import { isIP } from "node:net";
import { fail } from "./model.ts";
export const sessionName = "sf_hosted_session",
  workspaceName = "sf_hosted_workspace";
export function passwordHash(password: string) {
  const salt = randomBytes(16).toString("hex");
  return `${salt}.${scryptSync(password, salt, 64).toString("hex")}`;
}
export function matchesPassword(password: string, stored: string) {
  const [salt, hash] = stored.split(".");
  return (
    !!salt && !!hash && timingSafeEqual(scryptSync(password, salt, 64), Buffer.from(hash, "hex"))
  );
}
export function security() {
  const e = process.env;
  if (
    !e.HOSTED_SESSION_SECRET &&
    e.NODE_ENV === "production" &&
    e.HOSTED_ALLOW_EPHEMERAL_SESSION_SECRET !== "1"
  )
    throw Error("HOSTED_SESSION_SECRET is required");
  const secret = e.HOSTED_SESSION_SECRET || randomBytes(32);
  const configured =
    e.HOSTED_PUBLIC_ORIGIN ||
    (e.RENDER_EXTERNAL_HOSTNAME && `https://${e.RENDER_EXTERNAL_HOSTNAME}`);
  const origin = configured ? new URL(configured) : undefined;
  if (
    origin &&
    (!["http:", "https:"].includes(origin.protocol) || origin.href !== `${origin.origin}/`)
  )
    throw Error("Invalid public origin");
  const sign = (name: string, value: string) =>
    createHmac("sha256", secret).update(`${name}=${value}`).digest("base64url");
  return {
    origin(req: Request, externalCallback = false, probe = false) {
      const url = new URL(req.url),
        host = req.headers.get("host") ?? url.host;
      const local = /^(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?$/.test(host);
      const ip = host.replace(/:\d+$/, "");
      const internalProbe =
        probe &&
        (local || (isIP(ip) === 4 && /^(?:10\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.)/.test(ip)));
      if (!internalProbe && (origin ? host !== origin.host : !local)) fail(403, "Host not allowed");
      const proto =
        e.TRUST_PROXY === "1" && req.headers.get("x-forwarded-proto") === "https"
          ? "https:"
          : url.protocol;
      const external = origin?.origin ?? `${proto}//${host}`;
      if (
        !externalCallback &&
        !["GET", "HEAD", "OPTIONS"].includes(req.method) &&
        req.headers.get("origin") !== external
      )
        fail(403, "Origin not allowed");
      return external;
    },
    read(req: Request, name: string) {
      const cookie = req.headers
        .get("cookie")
        ?.split(/;\s*/)
        .find((v) => v.startsWith(`${name}=`))
        ?.slice(name.length + 1);
      if (!cookie) return;
      const [value, sig, ...extra] = cookie.split(".");
      if (!value || !sig || extra.length) return;
      const expected = Buffer.from(sign(name, value)),
        received = Buffer.from(sig);
      return expected.length === received.length && timingSafeEqual(expected, received)
        ? value
        : undefined;
    },
    cookie(name: string, value: string, origin: string) {
      return `${name}=${value ? `${value}.${sign(name, value)}` : ""}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${value ? 604800 : 0}${origin.startsWith("https:") ? "; Secure" : ""}`;
    },
  };
}
