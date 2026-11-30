import type { ArrClient, ArrExport, ArrLock, ArrSkillHit } from "./arr.ts";
import { sha256Ref } from "./digest.ts";
import {
  checkFiles,
  ID,
  isDigest,
  MAX_BUNDLE_SKILLS,
  MAX_QUERY_BYTES,
  MAX_SEARCH_RESULTS,
  MAX_TOTAL_BYTES,
  MAX_TOTAL_FILES,
  NAMESPACE,
  namespaceOf,
  VERSION,
} from "./rules.ts";
import { err, ok, type ResourceFile, type Result } from "./types.ts";

export type HostedArrScope = Readonly<{ tenantId: string; teamId: string; catalog: string }>;
type ArtifactRequest = { operation: "lock" | "export" | "skill"; id: string; version: string };
export type HostedArrRequest = HostedArrScope & (ArtifactRequest | { operation: "search" });
export type HostedArrGrant = {
  /** SHA-256 of the complete broker response bytes, from trusted catalog configuration. */
  digest?: string;
  /** Optional broker-issued credential scoped to the tenant, team, catalog and operation. */
  authorization?: string;
};
export type HostedArrOptions = HostedArrScope & {
  /** Trusted deployment configuration. Omit to disable hosted ARR. */
  baseUrl?: string;
  fetch?: (request: Request) => Promise<Response>;
  allowlist(
    request: Readonly<HostedArrRequest>,
    signal: AbortSignal,
  ): HostedArrGrant | undefined | Promise<HostedArrGrant | undefined>;
};

export interface HostedResources {
  client(scope: Omit<HostedArrScope, "catalog">, catalogId: string): ArrClient;
}

function brokerUrl(baseUrl: string) {
  const url = new URL(baseUrl);
  const local = ["127.0.0.1", "[::1]", "localhost"].includes(url.hostname);
  if (
    (url.protocol !== "https:" && !(url.protocol === "http:" && local)) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  )
    throw Error("Invalid hosted ARR broker URL");
  return url.href.replace(/\/$/, "");
}

async function responseBytes(response: Response, limit: number) {
  if (!response.body) return Buffer.alloc(0);
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return Buffer.concat(chunks, size);
      size += value.byteLength;
      if (size > limit) {
        await reader.cancel();
        throw Error("Hosted ARR response is too large");
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
}

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw Error("Expected an object");
  return value as Record<string, unknown>;
}
function string(value: unknown): string {
  if (typeof value !== "string") throw Error("Expected a string");
  return value;
}
function digest(value: unknown) {
  if (!isDigest(value)) throw Error("Expected a SHA-256 digest");
  return value;
}
function release(id: unknown, version: unknown) {
  const i = string(id);
  const v = string(version);
  if (!ID.test(i) || !VERSION.test(v) || i.length > 256 || v.length > 128)
    throw Error("Invalid ARR release");
  return { id: i, version: v };
}
function lockDoc(value: unknown): ArrLock {
  const row = object(value);
  if (!Array.isArray(row.components)) throw Error("Missing lock components");
  return {
    digest: digest(row.digest),
    components: row.components.map((value: unknown) => {
      const component = object(value);
      return {
        kind: string(component.kind),
        name: string(component.name),
        version: string(component.version),
        digest: digest(component.digest),
      };
    }),
  };
}
function files(value: unknown): ResourceFile[] {
  if (!Array.isArray(value)) throw Error("Missing ARR files");
  const decoded = value.map((value: unknown) => {
    const row = object(value);
    const content = string(row.content);
    const bytes = Buffer.from(content, "base64");
    if (
      bytes.toString("base64") !== content ||
      (row.executable !== undefined && typeof row.executable !== "boolean")
    )
      throw Error("Invalid ARR file");
    return {
      path: string(row.path),
      content: bytes,
      ...(row.executable ? { executable: true } : {}),
    };
  });
  if (checkFiles("ARR export", decoded)) throw Error("Invalid ARR file set");
  return decoded;
}
function pack(value: unknown): ArrExport {
  const row = object(value);
  if (!Array.isArray(row.skills) || row.skills.length > MAX_BUNDLE_SKILLS)
    throw Error("Invalid ARR pack components");
  const packFiles = files(row.files);
  const skills = row.skills.map((value: unknown) => {
    const skill = object(value);
    return { ...release(skill.id, skill.version), files: files(skill.files) };
  });
  const all = [...packFiles, ...skills.flatMap((skill) => skill.files)];
  if (
    all.length > MAX_TOTAL_FILES ||
    all.reduce((bytes, file) => bytes + file.content.length, 0) > MAX_TOTAL_BYTES
  )
    throw Error("ARR pack exceeds the resource limits");
  return { lock: lockDoc(row.lock), files: packFiles, skills };
}

/** JSON transport to a private catalog broker. Every artifact has an out-of-band SHA-256 pin. */
export function createHostedArrClient(options: HostedArrOptions): ArrClient {
  const { tenantId, teamId, catalog, baseUrl, fetch: fetcher = fetch, allowlist } = options;
  const scope = { tenantId, teamId, catalog };
  const segment = /^[a-zA-Z0-9_-][a-zA-Z0-9_.-]{0,127}$/;
  if (!Object.values(scope).every((id) => typeof id === "string" && segment.test(id)))
    throw Error("Invalid hosted ARR scope");
  const base = baseUrl === undefined ? undefined : brokerUrl(baseUrl);

  async function get<T>(
    request: ArtifactRequest | { operation: "search" },
    path: string,
    signal: AbortSignal,
    limit: number,
    parse: (value: unknown) => T,
  ): Promise<Result<T>> {
    if (!base) return err("policy_denied", "Hosted ARR is disabled");
    try {
      const grant = await allowlist({ ...scope, ...request }, signal);
      if (!grant) return err("policy_denied", "Private ARR operation is outside the allowlist");
      const pin = grant.digest;
      if ((request.operation !== "search" || pin !== undefined) && !isDigest(pin))
        return err("lock_mismatch", "Missing or invalid hosted ARR SHA-256 pin");
      const headers = new Headers({
        accept: "application/json",
        "x-agentrail-tenant": tenantId,
        "x-agentrail-team": teamId,
        "x-agentrail-catalog": catalog,
      });
      if (grant.authorization) headers.set("authorization", grant.authorization);
      const response = await fetcher(
        new Request(`${base}/v1/tenants/${tenantId}/teams/${teamId}/catalogs/${catalog}/${path}`, {
          headers,
          signal,
          redirect: "error",
          cache: "no-store",
        }),
      );
      if (!response.ok || response.redirected || response.status !== 200) {
        await response.body?.cancel();
        if (response.status === 404)
          return err("resource_not_found", "Private ARR release was not found");
        if (response.status === 401 || response.status === 403)
          return err("policy_denied", "Private ARR broker denied access");
        return err("resource_unavailable", "Private ARR broker request failed");
      }
      let bytes: Buffer;
      try {
        bytes = await responseBytes(response, limit);
      } catch {
        return err("resource_invalid", "Could not read a bounded private ARR response");
      }
      if (pin !== undefined && sha256Ref(bytes) !== pin)
        return err("lock_mismatch", "Private ARR response does not match its SHA-256 pin");
      try {
        return ok(parse(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes))));
      } catch {
        return err("resource_invalid", "Invalid private ARR response");
      }
    } catch {
      return err("resource_unavailable", "Private ARR policy or transport is unavailable");
    }
  }

  function artifact<T>(
    operation: ArtifactRequest["operation"],
    id: string,
    version: string,
    signal: AbortSignal,
    limit: number,
    parse: (value: unknown) => T,
  ): Promise<Result<T>> {
    if (!ID.test(id) || !VERSION.test(version) || id.length > 256 || version.length > 128)
      return Promise.resolve(err("resource_invalid", "Invalid private ARR release"));
    const path =
      operation === "skill"
        ? `skills/${id}/versions/${version}`
        : `agents/${id}/versions/${version}/${operation}`;
    return get({ operation, id, version }, path, signal, limit, parse);
  }

  return {
    privateCatalog: true,
    async lock(id, version, signal) {
      const result = await artifact("lock", id, version, signal, 1024 * 1024, lockDoc);
      return !result.ok && result.error.code === "resource_not_found" ? ok(undefined) : result;
    },
    export: (id, version, signal) =>
      artifact("export", id, version, signal, 32 * 1024 * 1024, pack),
    skill: (id, version, signal) =>
      artifact("skill", id, version, signal, 8 * 1024 * 1024, (value) => {
        const row = object(value);
        return { files: files(row.files), arrDigest: digest(row.arrDigest) };
      }),
    search(query, { limit, namespaces }, signal) {
      if (
        Buffer.byteLength(query) > MAX_QUERY_BYTES ||
        !Number.isSafeInteger(limit) ||
        limit < 1 ||
        limit > MAX_SEARCH_RESULTS ||
        !namespaces.length ||
        namespaces.length > MAX_SEARCH_RESULTS ||
        namespaces.some((name) => !NAMESPACE.test(name))
      )
        return Promise.resolve(err("resource_invalid", "Invalid private ARR search"));
      const approved = new Set(namespaces);
      const params = new URLSearchParams({ q: query, limit: String(limit) });
      for (const name of approved) params.append("namespace", name);
      return get({ operation: "search" }, `search?${params}`, signal, 1024 * 1024, (value) => {
        if (!Array.isArray(value) || value.length > limit)
          throw Error("Invalid ARR search results");
        return value.map((value: unknown): ArrSkillHit => {
          const row = object(value);
          const candidate = release(row.id, row.version);
          if (!approved.has(namespaceOf(candidate.id))) throw Error("Unexpected ARR namespace");
          return {
            ...candidate,
            description: string(row.description),
            arrDigest: digest(row.arrDigest),
          };
        });
      });
    },
  };
}
