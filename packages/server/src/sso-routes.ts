import type {
  LoginContext,
  LoginResult,
  LoginSession,
  OrgHierarchy,
  oidcAdapter,
  samlAdapter,
} from "@agentrail/directory";
import { SsoStartLimit, startLimiter } from "@agentrail/directory";
import {
  type AuditAuthority,
  type AuditScope,
  auditAllowed,
  exportAuditBundle,
  type SignedAuditAnchor,
} from "./audit-export.ts";
import { readBytes } from "./body.ts";
import type { Caller } from "./team.ts";

type Connection =
  | { kind: "oidc"; adapter: ReturnType<typeof oidcAdapter> }
  | { kind: "saml"; adapter: ReturnType<typeof samlAdapter> };
export interface SsoOptions {
  /** Derive scope and connection from trusted routing, browserId from a secure browser cookie. */
  context(request: Request): Promise<Omit<LoginContext, "link">>;
  /** Peer IP from the trusted listener or ingress. Loopback deployments share a local bucket. */
  clientIp?(request: Request): string;
  connection(context: LoginContext): Connection;
  session(request: Request): Promise<LoginSession | undefined>;
  /** Enforce CSRF/origin for initiation, including linking. */
  allowedStart(request: Request): Promise<boolean>;
  /** Commit JIT or dual-proof linking atomically. Issue a session only after admission. */
  finish(result: LoginResult, session: LoginSession | undefined): Promise<Response>;
  /** Return only branches visible to this caller. */
  hierarchy(
    request: Request,
    caller?: Caller,
  ): Promise<
    | (Pick<OrgHierarchy, "orgId" | "teams"> & { connection?: { name: string; linked: boolean } })
    | undefined
  >;
  audit?: AuditExportHost;
}
export interface SsoRouteHost extends SsoOptions {
  audit: AuditExportHost;
}
export interface AuditExportHost {
  scope(request: Request): Promise<AuditScope>;
  /** Includes the authenticated caller in team mode and the original export scope in all modes. */
  rights(request: Request, caller?: AuditScope & Partial<Caller>): Promise<AuditAuthority>;
  recordRequest(request: Request, scope: AuditScope): Promise<void>;
  capture(scope: AuditScope): Promise<{
    commits: Parameters<typeof exportAuditBundle>[2];
    signing: Parameters<typeof exportAuditBundle>[3];
  }>;
  publish(checkpoint: SignedAuditAnchor): Promise<void>;
}
const refused = (status: number) =>
  new Response(null, { status, headers: { "cache-control": "no-store" } });
export function ssoRoutes(host: SsoOptions | undefined, audit = host?.audit) {
  const allowIp = startLimiter(Date.now, 120);
  return async (
    request: Request,
    caller?: Caller,
    peerIp = "loopback",
  ): Promise<Response | undefined> => {
    const { pathname } = new URL(request.url);
    const authorityContext = ({ tenantId, teamId }: AuditScope) => ({
      tenantId,
      teamId,
      ...caller,
    });
    if (host && pathname === "/api/v0/org" && request.method === "GET") {
      const view = await host.hierarchy(request, caller);
      if (!view) return refused(403);
      const canExport = audit
        ? auditAllowed(await audit.rights(request, authorityContext(await audit.scope(request))))
        : false;
      return Response.json({ ...view, canExport }, { headers: { "cache-control": "no-store" } });
    }
    if (audit && pathname === "/api/v0/audit/export" && request.method === "GET") {
      const scope = await audit.scope(request);
      if (!auditAllowed(await audit.rights(request, authorityContext(scope)))) return refused(403);
      await audit.recordRequest(request, scope);
      const { commits, signing } = await audit.capture(scope);
      const rights = await audit.rights(request, authorityContext(scope));
      if (!auditAllowed(rights)) return refused(403);
      const exported = exportAuditBundle(scope, rights, commits, signing);
      await audit.publish(exported.checkpoint);
      if (!auditAllowed(await audit.rights(request, authorityContext(scope)))) return refused(403);
      return new Response(exported.bundle, {
        headers: {
          "content-type": "application/x-ndjson",
          "content-disposition": 'attachment; filename="team-audit.jsonl"',
          "cache-control": "no-store",
        },
      });
    }
    const route = pathname.match(
      /^\/api\/v0\/sso\/(oidc\/start|oidc\/callback|saml\/request|saml\/acs|link)$/,
    )?.[1];
    if (!route || !host) return;
    if (request.method !== (route === "oidc/callback" ? "GET" : "POST")) return refused(405);
    try {
      const ctx = await host.context(request),
        conn = host.connection(ctx);
      if (route !== "link" && !route.startsWith(`${conn.kind}/`)) return refused(400);
      if (route === "oidc/callback" || route === "saml/acs") {
        let result: LoginResult;
        if (conn.kind === "oidc") result = await conn.adapter.complete(request.url, ctx.browserId);
        else {
          if (!request.headers.get("content-type")?.startsWith("application/x-www-form-urlencoded"))
            return refused(415);
          const bytes = await readBytes(request, 1_500_000);
          if (!bytes) return refused(413);
          const [encoded, ...extra] = new URLSearchParams(bytes.toString()).getAll("SAMLResponse");
          if (!encoded || extra.length) return refused(400);
          result = await conn.adapter.complete(
            Buffer.from(encoded, "base64").toString("utf8"),
            ctx.browserId,
          );
        }
        if (
          result.context.tenantId !== ctx.tenantId ||
          result.context.teamId !== ctx.teamId ||
          result.context.connectionId !== ctx.connectionId
        )
          return refused(403);
        const session = result.context.link ? await host.session(request) : undefined;
        if (
          result.context.link &&
          (!session ||
            session.tenantId !== ctx.tenantId ||
            session.teamId !== ctx.teamId ||
            session.userId !== result.context.link.userId ||
            session.sessionId !== result.context.link.sessionId)
        )
          return refused(403);
        return await host.finish(result, session);
      }
      if (!(await host.allowedStart(request))) return refused(403);
      if (!allowIp(JSON.stringify([ctx.tenantId, host.clientIp?.(request) ?? peerIp])))
        return refused(429);
      const link = route === "link" ? await host.session(request) : undefined;
      if (
        route === "link" &&
        (!link || link.tenantId !== ctx.tenantId || link.teamId !== ctx.teamId)
      )
        return refused(403);
      return new Response(null, {
        status: 303,
        headers: {
          location: conn.adapter.start({ ...ctx, ...(link && { link }) }),
          "cache-control": "no-store",
        },
      });
    } catch (error) {
      return refused(error instanceof SsoStartLimit ? 429 : 400);
    }
  };
}
