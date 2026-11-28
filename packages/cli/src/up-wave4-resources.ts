/**
 * Task profiles resolved at the coordinator in `factory up` (P2-48, wiring P2-46's
 * `wireResources`; ADR-0019 §7).
 *
 * - **When.** Only when some task profile names `resources`. Otherwise `requestOptions.profiles`
 *   stays unset and nothing new runs.
 * - **The catalog.** `factory up` compiles `.factory/` from the working tree, so the reviewed
 *   catalog commit is the checkout's `HEAD`, read once at startup as a full commit id. What is
 *   served is `.factory/resources` at that commit, never the working tree: uncommitted changes
 *   there are named in a warning at startup. A checkout that isn't a git repository with a
 *   commit can't serve its profiles' resources, so `factory up` doesn't start.
 * - **MCP.** A resolved bundle names its MCP servers by the deployment's credential-free gateway
 *   URL (`mcpGateway`). With a bundle, the gateway binding is scoped to the bundle's servers with
 *   the profile's tool grants (`mcpScoped`).
 */
import { execFile } from "node:child_process";
import { realpathSync } from "node:fs";
import { join, relative, sep } from "node:path";
import type {
  AgentStageRequest,
  AttemptProfileResolution,
  BlobStore,
  CompiledFactory,
} from "@agentrail/workflow";
import type { ResolverOptions } from "../../resources/src/index.ts";
import { wireResources } from "./up-resources.ts";

/** The task profiles, across the factory's workflows, that name `resources`. */
export function profilesWithResources(factory: CompiledFactory): string[] {
  const names = new Set<string>();
  for (const w of factory.workflows)
    for (const [name, spec] of Object.entries(w.profiles)) if (spec.resources) names.add(name);
  return [...names].sort();
}

function git(cwd: string, args: string[]): Promise<{ code: number; out: string }> {
  return new Promise((resolve) => {
    execFile(
      "git",
      ["-c", "core.quotePath=false", ...args],
      { cwd, encoding: "utf8", timeout: 30_000, maxBuffer: 4 * 1024 * 1024 },
      (error, stdout) =>
        resolve({
          code: error ? (typeof error.code === "number" ? error.code : 1) : 0,
          out: stdout.trim(),
        }),
    );
  });
}

export type ReviewedCatalog = {
  /** The repository's top level, absolute: the git catalog reads it in place. */
  repository: string;
  /** `HEAD` at startup, a full commit id. */
  commit: string;
  /** `.factory/resources`, relative to the repository's top level. */
  root: string;
  /** Paths under `root` whose working-tree state differs from `commit` (not served). */
  uncommitted: string[];
};

/** The reviewed catalog of the checkout holding `.factory/` at `root`: its `HEAD`. */
export async function reviewedCatalog(
  root: string,
): Promise<{ ok: true; value: ReviewedCatalog } | { ok: false; error: string }> {
  const top = await git(root, ["rev-parse", "--show-toplevel"]);
  if (top.code !== 0 || !top.out) return { ok: false, error: `${root} isn't in a git repository` };
  const head = await git(root, ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"]);
  if (head.code !== 0 || !/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/.test(head.out))
    return { ok: false, error: `the git repository at ${top.out} has no commit yet` };
  const repository = realpathSync(top.out);
  const catalog = relative(repository, join(realpathSync(root), ".factory", "resources"))
    .split(sep)
    .join("/");
  const status = await git(repository, [
    "status",
    "--porcelain",
    "--untracked-files=all",
    "--",
    catalog,
  ]);
  const uncommitted =
    status.code === 0
      ? status.out
          .split("\n")
          .filter(Boolean)
          .map((line) => line.slice(3))
      : [];
  return { ok: true, value: { repository, commit: head.out, root: catalog, uncommitted } };
}

/**
 * `requestOptions.profiles` for `factory up`, or undefined when no task profile names
 * `resources`. Throws, with the reason, when they can't be served.
 */
export async function wireProfileResources(input: {
  factory: CompiledFactory;
  /** The directory holding `.factory/`. */
  root: string;
  stateDir: string;
  blobs: Pick<BlobStore, "put">;
  mcpGateway?: ResolverOptions["mcpGateway"];
  warn(message: string): void;
}): Promise<AttemptProfileResolution | undefined> {
  const named = profilesWithResources(input.factory);
  if (named.length === 0) return undefined;
  const catalog = await reviewedCatalog(input.root);
  if (!catalog.ok)
    throw new Error(
      `${named.length > 1 ? `task profiles ${named.join(", ")} name` : `task profile ${named[0]} names`} resources, which are served from the git catalog in .factory/resources at the checkout's HEAD, and ${catalog.error}. Commit .factory/ first.`,
    );
  const { repository, commit, root, uncommitted } = catalog.value;
  if (uncommitted.length > 0)
    input.warn(
      `.factory/resources has uncommitted changes (${uncommitted.slice(0, 5).join(", ")}${uncommitted.length > 5 ? ", …" : ""}): task profiles resolve from the catalog at HEAD (${commit.slice(0, 12)}), so they aren't served until committed`,
    );
  return wireResources({
    catalog: { repository, commit, root },
    mirrorDir: join(input.stateDir, "resource-mirror"),
    blobs: input.blobs,
    ...(input.mcpGateway ? { mcpGateway: input.mcpGateway } : {}),
  });
}

/**
 * The request the MCP gateway binding is scoped by (ADR-0019 §7): with a resolved bundle, the
 * profile's tool grants for the bundle's servers only. Without one, the request as it is.
 */
export function mcpScoped<R extends Pick<AgentStageRequest, "profile" | "resources">>(
  request: R,
): R {
  const { profile, resources } = request;
  const grants = profile?.spec.mcp;
  if (!resources?.bundle || !profile || !grants) return request;
  const servers = new Set(resources.mcp.map((m) => m.server));
  return {
    ...request,
    profile: {
      ...profile,
      spec: { ...profile.spec, mcp: grants.filter((g) => servers.has(g.server)) },
    },
  };
}
