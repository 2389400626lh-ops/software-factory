import { createScimEngine, type ScimRequest, type ScimResource } from "@agentrail/directory";
import { body, fail, HttpError } from "./model.ts";

export type HostedScimOptions = Parameters<typeof createScimEngine>[0] & {
  /** Trusted, persistent account link. Never derive this from email or a request header. */
  principalFor(userId: string): { tenantId: string; scimId: string } | undefined;
};

function problem(status: number, detail: string) {
  return Response.json(
    { schemas: ["urn:ietf:params:scim:api:messages:2.0:Error"], status: String(status), detail },
    {
      status,
      headers: {
        "content-type": "application/scim+json",
        ...(status === 401 && { "www-authenticate": "Bearer" }),
      },
    },
  );
}
export function hostedDirectory(options: HostedScimOptions) {
  const engine = createScimEngine(options);
  function matches(userId: string, event: { tenantId: string; userId: string }) {
    const principal = options.principalFor(userId);
    return principal?.tenantId === event.tenantId && principal.scimId === event.userId;
  }
  function stamp(userId: string) {
    const principal = options.principalFor(userId);
    if (!principal) return undefined;
    const { tenantId, scimId } = principal;
    const entry = options.store
      .read(tenantId)
      .entries.find((e) => e.resource.id === scimId && e.resource.meta.resourceType === "User");
    if (!entry || entry.deleted || !entry.resource.active) return null;
    return JSON.stringify([tenantId, scimId, entry.generation]);
  }
  function location(resource: ScimResource) {
    resource.meta.location = "/api/hosted" + resource.meta.location;
  }
  return {
    capture(userId: string) {
      const generation = stamp(userId);
      if (generation === null) fail(401, "Directory identity inactive");
      return generation;
    },
    active(userId: string) {
      return stamp(userId) !== null;
    },
    eligible(userId: string, generation?: string) {
      return stamp(userId) === generation;
    },
    matches,
    subscribe: engine.onUserRevoked,
    onRevoked(userId: string, close: () => void) {
      return engine.onUserRevoked((event) => {
        if (matches(userId, event)) close();
      });
    },
    async route(req: Request, path: string) {
      const bearer = /^Bearer +([A-Za-z0-9._~+/-]+=*)$/i.exec(
        req.headers.get("authorization") ?? "",
      )?.[1];
      if (!bearer || !options.authenticate(bearer))
        return problem(401, "Invalid provisioning credential");
      const match = /^\/api\/hosted\/scim\/v2\/(Users|Groups)(?:\/([^/]+))?$/.exec(path);
      if (!match) return problem(404, "Unknown SCIM route");
      const method = req.method;
      if (
        method !== "GET" &&
        method !== "POST" &&
        method !== "PUT" &&
        method !== "PATCH" &&
        method !== "DELETE"
      )
        return problem(405, "Unsupported method");
      const params = new URL(req.url).searchParams;
      const request: ScimRequest = {
        collection: match[1] === "Users" ? "Users" : "Groups",
        method,
        ...(match[2] && { id: match[2] }),
        ...(req.headers.has("if-match") && { ifMatch: req.headers.get("if-match")! }),
        ...(params.has("filter") && { filter: params.get("filter")! }),
        ...(params.has("count") && { count: Number(params.get("count")) }),
        ...(params.has("startIndex") && { startIndex: Number(params.get("startIndex")) }),
      };
      if (method === "POST" || method === "PUT" || method === "PATCH") {
        try {
          request.body = await body(req);
        } catch (error) {
          if (error instanceof HttpError) return problem(error.status, error.message);
          throw error;
        }
      }
      const result = engine.handle(bearer, request);
      const data = result.body;
      if (data && "meta" in data) location(data);
      if (data && "Resources" in data) data.Resources.forEach(location);
      return new Response(data && JSON.stringify(data), {
        status: result.status,
        headers: {
          "content-type": "application/scim+json",
          ...(result.etag && { etag: result.etag }),
          ...(result.location && { location: "/api/hosted" + result.location }),
        },
      });
    },
  };
}
export type HostedDirectory = ReturnType<typeof hostedDirectory>;
