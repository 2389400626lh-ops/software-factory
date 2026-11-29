import type { HttpTransport } from "./e2b-process.ts";
import {
  type Labels,
  noCapabilities,
  SandboxError,
  type SandboxProvider,
  type SandboxRef,
  type SandboxSpec,
} from "./index.ts";
import { positiveNumber, referenceProvider, unsupported } from "./reference.ts";
import { capture } from "./transport.ts";
import {
  identifier,
  record,
  unavailable,
  type VercelRequest,
  vercelProcess,
} from "./vercel-process.ts";

export const vercelCapabilities = Object.freeze({
  ...noCapabilities,
  exposedPorts: true,
  snapshots: true,
  egressControl: true,
});
export interface VercelOptions {
  token: string;
  projectId: string;
  teamId: string;
  region?: string;
  fetch?: HttpTransport;
}

export class VercelSandboxProvider implements SandboxProvider {
  readonly id = "vercel";
  private readonly local: SandboxProvider;
  private readonly request: VercelRequest;
  private readonly projectId: string;
  constructor(options: VercelOptions) {
    if (!options.token?.trim() || !options.projectId || !options.teamId || "baseUrl" in options)
      throw new SandboxError("invalid", "Invalid Vercel account configuration");
    const { token, projectId, teamId, region, fetch: fetcher = fetch } = options;
    this.projectId = projectId;
    const request: VercelRequest = async (path, method = "GET", body, signal) => {
      const url = new URL("https://api.vercel.com" + path);
      url.searchParams.set("teamId", teamId);
      let response: Response;
      try {
        response = await fetcher(url.href, {
          method,
          redirect: "error",
          headers: { authorization: "Bearer " + token, "content-type": "application/json" },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
          signal: signal ?? AbortSignal.timeout(30000),
        });
      } catch {
        throw unavailable();
      }
      if (response.status === 404 && (method === "DELETE" || path.endsWith("/stop")))
        return response;
      if (!response.ok)
        throw new SandboxError(
          response.status === 429 || response.status >= 500 ? "unavailable" : "invalid",
          "Vercel sandbox request failed",
        );
      return response;
    };
    this.request = request;
    function validateEnv(env: Labels) {
      if (
        Object.entries(env).some(
          ([k, v]) => k.toUpperCase() === "VERCEL_TOKEN" || v.includes(token),
        )
      )
        throw new SandboxError("invalid", "Environment contains a control credential");
    }
    this.local = referenceProvider({
      id: this.id,
      isolation: "microvm",
      capabilities: vercelCapabilities,
      provision: async (uuid, spec) => {
        validateEnv(spec.env ?? {});
        if (spec.devcontainer || Object.keys(spec.resources ?? {}).some((k) => k !== "cpus"))
          unsupported("requested resources");
        if (spec.resources?.cpus !== undefined) positiveNumber(spec.resources.cpus, "cpus");
        if (spec.snapshot && spec.image)
          throw new SandboxError("invalid", "Conflicting sandbox source");
        const name = "ar-" + uuid;
        const response = await request("/v3/sandboxes", "POST", {
          projectId,
          name,
          persistent: false,
          region,
          failoverRegions: [],
          timeout: spec.ttlMs,
          ports: spec.ports,
          resources: spec.resources?.cpus ? { vcpus: spec.resources.cpus } : undefined,
          image: spec.image,
          source: spec.snapshot ? { type: "snapshot", snapshotId: spec.snapshot.id } : undefined,
          tags: { ...spec.labels, "io.agentrail.provider": "vercel" },
          networkPolicy:
            spec.network?.mode === "allowlist"
              ? { allow: spec.network.allow }
              : { mode: spec.network?.mode ?? "deny-all" },
        });
        try {
          const data = record(await response.json());
          if (record(data.sandbox).name !== name) throw unavailable();
          const session = "/v2/sandboxes/sessions/" + identifier(record(data.session).id);
          const root = "/vercel/sandbox/agentrail-workspace";
          const invoke = (argv: readonly string[]) => () => vercelProcess(request, session, argv);
          await capture(
            invoke(spec.snapshot ? ["test", "-d", root] : ["mkdir", "-m", "700", root]),
          );
          return {
            id: name,
            root,
            invoke,
            validateEnv,
            async stop() {
              await request(session + "/stop", "POST");
            },
            destroy: () => this.destroyById(name),
            snapshotStops: true,
            async snapshot() {
              try {
                return {
                  id: identifier(
                    record(
                      record(await (await request(session + "/snapshot", "POST")).json()).snapshot,
                    ).id,
                  ),
                };
              } catch {
                throw unavailable();
              }
            },
            async expose(port: number) {
              try {
                if (!Array.isArray(data.routes)) throw unavailable();
                const route = data.routes.find((r) => record(r).port === port);
                if (typeof route?.url !== "string") throw unavailable();
                const url = new URL(route.url);
                if (url.protocol !== "https:" || url.username || url.password) throw unavailable();
                return url;
              } catch {
                throw unavailable();
              }
            },
          };
        } catch {
          await this.destroyById(name);
          throw unavailable();
        }
      },
    });
  }
  capabilities() {
    return vercelCapabilities;
  }
  create(spec: SandboxSpec) {
    return this.local.create(spec);
  }
  async destroyById(id: string) {
    await this.request(
      "/v2/sandboxes/" + identifier(id) + "?projectId=" + encodeURIComponent(this.projectId),
      "DELETE",
    );
  }
  async list(labels: Labels = {}): Promise<SandboxRef[]> {
    const result = new Map(
      (await this.local.list(labels)).filter((r) => r.state === "stopped").map((r) => [r.id, r]),
    );
    const params = new URLSearchParams({ project: this.projectId, namePrefix: "ar-" });
    const seen = new Set<string>();
    try {
      for (;;) {
        const data = record(await (await this.request("/v2/sandboxes?" + params)).json());
        if (!Array.isArray(data.sandboxes)) throw unavailable();
        for (const row of data.sandboxes) {
          const tags = { ...row.tags };
          if (tags["io.agentrail.provider"] !== "vercel") continue;
          delete tags["io.agentrail.provider"];
          if (Object.entries(labels).every(([k, v]) => Object.hasOwn(tags, k) && tags[k] === v))
            result.set(identifier(row.name), {
              id: row.name,
              labels: tags,
              state: row.status === "running" ? "running" : "stopped",
              isolation: "microvm",
            });
        }
        const next = record(data.pagination).next;
        if (next === null) return [...result.values()];
        if (typeof next !== "string" || !next || seen.has(next)) throw unavailable();
        seen.add(next);
        params.set("cursor", next);
      }
    } catch {
      throw unavailable();
    }
  }
}
