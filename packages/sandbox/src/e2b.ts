import { envdProcess, type HttpTransport } from "./e2b-process.ts";
import {
  type Labels,
  noCapabilities,
  SandboxError,
  type SandboxProvider,
  type SandboxRef,
  type SandboxSpec,
} from "./index.ts";
import { referenceProvider, unsupported } from "./reference.ts";
import { capture } from "./transport.ts";

export const e2bCapabilities = Object.freeze({
  ...noCapabilities,
  exposedPorts: true,
  snapshots: true,
  egressControl: true,
});
export interface E2BOptions {
  apiKey?: string;
  template?: string;
  fetch?: HttpTransport;
}

/** The template must provide the reference workspace tools' Python 3.12+ runtime. */
export class E2BSandboxProvider implements SandboxProvider {
  readonly id = "e2b";
  private readonly provider: SandboxProvider;
  readonly destroyById: (id: string) => Promise<void>;
  constructor(options: E2BOptions = {}) {
    const configuredKey = options.apiKey ?? process.env.E2B_API_KEY;
    if (!configuredKey?.trim()) throw new SandboxError("invalid", "E2B API key is required");
    const apiKey: string = configuredKey;
    const fetcher = options.fetch ?? fetch;
    async function control(path: string, method: string, body?: unknown) {
      try {
        const res = await fetcher("https://api.e2b.app" + path, {
          method,
          headers: { "X-API-Key": apiKey, "Content-Type": "application/json" },
          ...(body ? { body: JSON.stringify(body) } : {}),
          signal: AbortSignal.timeout(30000),
          redirect: "error",
        });
        if (method === "DELETE" && res.status === 404) return;
        if (!res.ok && res.status < 500 && res.status !== 429)
          throw new SandboxError("invalid", "E2B sandbox lifecycle request failed");
        if (!res.ok) throw new Error();
        if (method !== "DELETE" && res.status !== 204) return await res.json();
      } catch (error) {
        if (error instanceof SandboxError && error.code === "invalid")
          throw new SandboxError("invalid", "E2B sandbox lifecycle request failed");
        throw new SandboxError("unavailable", "E2B sandbox lifecycle request failed");
      }
    }
    this.destroyById = async (id) => {
      if (!/^[a-z0-9-]+$/.test(id)) throw new SandboxError("invalid", "Invalid sandbox ID");
      await control("/sandboxes/" + id, "DELETE");
    };
    function validateEnv(env: Readonly<Record<string, string>>) {
      if (
        Object.entries(env).some(
          ([key, value]) => key.toUpperCase() === "E2B_API_KEY" || value.includes(apiKey),
        )
      )
        throw new SandboxError(
          "invalid",
          "Sandbox environment contains a control-plane credential",
        );
    }
    const local = referenceProvider({
      id: this.id,
      isolation: "microvm",
      capabilities: e2bCapabilities,
      async provision(_localId, spec) {
        validateEnv(spec.env ?? {});
        if (spec.devcontainer || Object.keys(spec.resources ?? {}).length)
          unsupported("devcontainer or resource overrides");
        if (spec.snapshot && (!spec.snapshot.id || spec.image))
          throw new SandboxError(
            "invalid",
            "Restoring requires a snapshot ID and no image override",
          );
        const created = await control("/v2/sandboxes", "POST", {
          templateID: spec.snapshot?.id ?? spec.image ?? options.template ?? "base",
          timeout: Math.ceil(spec.ttlMs / 1000) + 5,
          metadata: { ...spec.labels, "io.agentrail.provider": "e2b" },
          allow_internet_access:
            spec.network?.mode === "allow-all" || spec.network?.mode === "allowlist",
          network: {
            allowPublicTraffic: !!spec.ports?.length,
            ...(spec.network?.mode === "allowlist"
              ? { denyOut: ["0.0.0.0/0", "::/0"], allowOut: spec.network.allow }
              : {}),
          },
        });
        if (!created || typeof created !== "object" || !("sandboxID" in created))
          throw new SandboxError("unavailable", "Missing E2B connection details");
        const id = created.sandboxID;
        if (typeof id !== "string" || !/^[a-z0-9-]+$/.test(id))
          throw new SandboxError("unavailable", "Invalid E2B sandbox ID");
        const destroy = async () => {
          await control("/sandboxes/" + id, "DELETE");
        };
        try {
          const domain = ("domain" in created ? created.domain : null) ?? "e2b.app";
          const token = "envdAccessToken" in created ? created.envdAccessToken : undefined;
          if (
            typeof domain !== "string" ||
            !/^[a-z0-9-]+(?:\.[a-z0-9-]+)+$/i.test(domain) ||
            typeof token !== "string" ||
            !token
          )
            throw new SandboxError("unavailable", "Invalid E2B connection details");
          const host = (port: number) => "https://" + port + "-" + id + "." + domain;
          // Snapshots retain this workspace path across VM IDs.
          const root = "/home/user/agentrail-workspace";
          const invoke = (argv: readonly string[]) => () =>
            envdProcess(fetcher, host(49983), token, argv);
          await capture(
            invoke(spec.snapshot ? ["test", "-d", root] : ["mkdir", "-m", "700", root]),
          );
          await control("/sandboxes/" + id + "/timeout", "POST", {
            timeout: Math.ceil(spec.ttlMs / 1000),
          });
          return {
            id,
            root,
            invoke,
            validateEnv,
            async snapshot() {
              const info = await control("/sandboxes/" + id + "/snapshots", "POST", {
                memory: false,
              });
              if (
                !info ||
                typeof info !== "object" ||
                !("snapshotID" in info) ||
                typeof info.snapshotID !== "string" ||
                !info.snapshotID
              )
                throw new SandboxError("unavailable", "Invalid E2B snapshot response");
              return { id: info.snapshotID };
            },
            stop: destroy,
            destroy,
            expose: async (port: number) => new URL(host(port)),
          };
        } catch (error) {
          await destroy();
          throw error;
        }
      },
    });
    this.provider = {
      ...local,
      async list(labels: Labels = {}) {
        const stopped = (await local.list(labels)).filter((ref) => ref.state === "stopped");
        const refs = new Map(stopped.map((ref) => [ref.id, ref]));
        const query = new URLSearchParams({
          metadata: new URLSearchParams({ ...labels, "io.agentrail.provider": "e2b" }).toString(),
        });
        const seen = new Set<string>();
        for (;;) {
          let rows: { sandboxID: string; metadata?: Record<string, string>; state: string }[];
          let next: string | null;
          try {
            const res = await fetcher("https://api.e2b.app/v2/sandboxes?" + query, {
              headers: { "X-API-Key": apiKey },
              redirect: "error",
              signal: AbortSignal.timeout(30000),
            });
            if (!res.ok) throw new Error();
            const data = await res.json();
            if (!Array.isArray(data)) throw new Error();
            rows = data;
            next = res.headers.get("x-next-token");
          } catch {
            throw new SandboxError("unavailable", "E2B sandbox listing failed");
          }
          for (const row of rows) {
            const metadata = { ...row.metadata };
            if (metadata["io.agentrail.provider"] !== "e2b") continue;
            delete metadata["io.agentrail.provider"];
            if (Object.entries(labels).every(([k, v]) => metadata[k] === v))
              refs.set(row.sandboxID, {
                id: row.sandboxID,
                labels: metadata,
                state: row.state === "paused" ? "stopped" : "running",
                isolation: "microvm",
              });
          }
          if (!next) break;
          if (seen.has(next)) throw new SandboxError("unavailable", "Invalid E2B pagination");
          seen.add(next);
          query.set("nextToken", next);
        }
        return [...refs.values()];
      },
    };
  }
  capabilities() {
    return e2bCapabilities;
  }
  create(spec: SandboxSpec) {
    return this.provider.create(spec);
  }
  list(labels?: Labels): Promise<SandboxRef[]> {
    return this.provider.list(labels);
  }
}
