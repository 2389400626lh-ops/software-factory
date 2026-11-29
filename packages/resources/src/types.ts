/**
 * The shapes every resource backend and the resolver share (architecture plan §5.7, ADR-0003).
 *
 * A **bundle** is what a TaskProfile pins (`resources.arr`): an agent id, a version and a
 * digest. Its content is the bundle's own files (`bundle.yaml`, prompts) and an ordered list of
 * skills, each pinned by its own digest. The **digest** is the factory's, never a backend's: the
 * SHA-256 of the bundle's file manifest and its skills' digests (`digest.ts`). So the same pin
 * resolves from the git catalog, the mirror or ARR, and a replay checks the exact bytes.
 */
import type { ArrBundle, ContextBudget, ExtraSkills, McpGrant } from "@agentrail/contracts";

export type Result<T, E = ResourceError> = { ok: true; value: T } | { ok: false; error: E };

/**
 * Why a resource couldn't be had.
 *
 * - `lock_mismatch`: a digest didn't match its pin or its lock, or the lock itself is missing,
 *   damaged or disagrees with what the catalog carries. Never retried, never fetched anew: the
 *   run fails closed until a person looks.
 * - `resource_not_found`: the backend has no such bundle, skill or version (and no pin for it).
 * - `resource_invalid`: the content breaks a rule (an unsafe path, a symlink, no `SKILL.md`, an
 *   MCP server the profile doesn't grant, too large).
 * - `policy_denied`: the profile doesn't allow it (no search, a namespace outside the policy,
 *   the limit reached).
 * - `resource_unavailable`: the backend couldn't be reached and the mirror had no copy.
 *   Retryable.
 */
export type ResourceErrorCode =
  | "lock_mismatch"
  | "resource_not_found"
  | "resource_invalid"
  | "policy_denied"
  | "resource_unavailable";

export type ResourceError = { code: ResourceErrorCode; message: string; retryable: boolean };

export function err(code: ResourceErrorCode, message: string): { ok: false; error: ResourceError } {
  return { ok: false, error: { code, message, retryable: code === "resource_unavailable" } };
}

export function ok<T>(value: T): { ok: true; value: T } {
  return { ok: true, value };
}

/** A file of a bundle or a skill, relative to its directory. */
export type ResourceFile = {
  path: string;
  content: Uint8Array;
  /** Git's 100755. Allowed in pinned bundles; a text skill from search has none. */
  executable?: boolean;
};

/** `<namespace>/<name>`, as in the TaskProfile schema's `ArrBundle.agent`. */
export type ResourceId = string;

/** Where a resolved resource came from, for the run ledger. */
export type Provenance = {
  /** The backend that served the bytes this time. */
  served: "git" | "arr" | "mirror";
  /** The backend the bytes first came from (the mirror keeps it). */
  origin: "git" | "arr";
  /** The git catalog's repository and the reviewed commit read. */
  repository?: string;
  commit?: string;
  /**
   * ARR's own lock digest (ADR-0003). For a bundle, provenance only; for a skill ARR served, ARR's
   * digest of it, which the ARR backend has checked against the bytes.
   */
  arrLock?: string;
};

/** What a backend returns for a pinned bundle, before the resolver checks anything. */
export type FetchedBundle = {
  /** The digest the backend's lock records for this agent and version. */
  locked: string;
  files: ResourceFile[];
  /** In the bundle's order. */
  skills: FetchedSkill[];
  provenance: Provenance;
};

export type FetchedSkill = {
  id: ResourceId;
  version: string;
  /** The digest the backend's lock records for this skill and version. */
  locked: string;
  files: ResourceFile[];
  provenance: Provenance;
};

/** A skill a search found: approved (in the backend's lock), not yet fetched. */
export type SkillCandidate = {
  id: ResourceId;
  version: string;
  /** The factory digest the backend's lock records, when it has a factory lock (git). */
  locked?: string;
  /**
   * ARR's digest for the skill, when ARR found it: the fetch must carry the same, and the ARR
   * backend checks the fetched bytes against it with ARR's algorithm. A candidate with neither
   * this nor `locked` is refused.
   */
  arrDigest?: string;
  description: string;
  /** Higher is better. Backends score however they like; ties go by id. */
  score: number;
};

export type SearchOptions = { namespaces: readonly string[]; limit: number };

/**
 * A source of bundles and skills: the git catalog or ARR. Backends report what their lock says
 * and the bytes they have; they don't decide whether those match. The resolver does, the same
 * way for every backend.
 */
export interface ResourceBackend {
  readonly privateCatalog?: true;
  readonly kind: "git" | "arr";
  bundle(pin: ArrBundle, signal: AbortSignal): Promise<Result<FetchedBundle>>;
  skill(id: ResourceId, version: string, signal: AbortSignal): Promise<Result<FetchedSkill>>;
  /** Approved skills only, from the allowed namespaces, best first, at most `limit`. */
  search(
    query: string,
    options: SearchOptions,
    signal: AbortSignal,
  ): Promise<Result<SkillCandidate[]>>;
}

/** An MCP server a bundle names, published as a credential-free gateway URL (ADR-0003). */
export type BundleMcpServer = { server: string; url: string };

export type ResolvedSkill = {
  id: ResourceId;
  /** The id's last segment: the directory the skill is rendered into. */
  name: string;
  version: string;
  digest: string;
  description?: string;
  files: ResourceFile[];
  provenance: Provenance;
};

export type ResolvedBundle = {
  agent: ResourceId;
  version: string;
  digest: string;
  /** The bundle's own files: `bundle.yaml` and its prompts. */
  files: ResourceFile[];
  prompts: { path: string; text: string }[];
  mcp: BundleMcpServer[];
  skills: ResolvedSkill[];
  provenance: Provenance;
};

/** What a run gets from its profile, resolved in the control plane at run start. */
export type ResolvedResources = {
  profile: string;
  bundle?: ResolvedBundle;
  /** The profile's MCP grants, unchanged: the gateway filters `tools/list` with them. */
  mcp: McpGrant[];
  context: ContextBudget;
  extraSkills?: ExtraSkills;
};

/** A profile as the resolver needs it: its name and spec. */
export type ProfileInput = {
  name: string;
  spec: {
    resources?: { arr?: ArrBundle; extra_skills?: ExtraSkills };
    mcp?: McpGrant[];
    context: ContextBudget;
  };
};

export type SkillSearchResult = {
  skills: ResolvedSkill[];
  /** Approved skills the search found but couldn't offer: not text-only, or a name taken. */
  skipped: { id: ResourceId; version: string; reason: string }[];
};

export interface ResourceResolver {
  /** The profile's pinned bundle, checked against its digest and the backend's lock. */
  resolve(profile: ProfileInput, signal: AbortSignal): Promise<Result<ResolvedResources>>;
  /**
   * Extra text skills, within the profile's `extra_skills` policy. `taken` names the skill
   * directories the run already renders (its agent's, its bundle's, earlier extras): none of
   * them is offered again. `extras` counts the extra skills already loaded, toward `max`.
   */
  searchSkills(
    profile: ProfileInput,
    query: string,
    loaded: { taken: readonly string[]; extras: number },
    signal: AbortSignal,
  ): Promise<Result<SkillSearchResult>>;
}
