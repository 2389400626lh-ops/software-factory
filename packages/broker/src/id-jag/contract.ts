import type { createScimEngine, TeamDirectoryView } from "@agentrail/directory";
import type { OutboundTransport } from "@agentrail/net/outbound-transport";
import type { PlacementFence, PlacementRegistry } from "@agentrail/residency";
import type { JSONWebKeySet } from "jose";
import type { ReplayCache } from "../client-auth.ts";
import type { SigningKey } from "../keys.ts";
import type { RunRegistry } from "../runs.ts";
import type { Secret } from "../secret.ts";

export interface IdJagEndpoint {
  url: string;
  fence: PlacementFence;
}
export interface IdJagServer {
  issuer: string;
  keys: JSONWebKeySet;
  endpoint: IdJagEndpoint;
  clientId: string;
  clientKey: SigningKey;
}
export interface IdJagConnection {
  tenantId: string;
  teamId: string;
  connectionId: string;
  revision: string;
  idpIssuer: string;
  oidcConnectionId: string;
  resourceAS: IdJagServer;
  resource: IdJagEndpoint;
}
/** Server-derived context from a verified run token, directory identity and selected MCP tool. */
export interface DelegatedUse {
  tenantId: string;
  teamId: string;
  cellId: string;
  connectionId: string;
  userId: string;
  subject: string;
  revocationGen: number;
  runId: string;
  runTokenJti: string;
  runTokenExpiresAt: number;
  leaseId: string;
  resource: string;
  tool: string;
}

export interface IdJagToolPolicy {
  directory: readonly string[];
  lease: readonly string[];
  allowed: readonly string[];
  required: readonly string[];
}

export interface IdJagDependencies<Input, Output> {
  /** Trusted registrations for this connection. */
  idps: ReadonlyMap<string, IdJagServer>;
  placements: Pick<PlacementRegistry, "lookup">;
  directory(use: DelegatedUse): Pick<TeamDirectoryView, "user" | "resolve">;
  scim: Pick<
    ReturnType<typeof createScimEngine>,
    "isUserRevoked" | "revocationGenerationFor" | "onUserRevoked"
  >;
  runs: Pick<RunRegistry, "status" | "leaseDeadline" | "revokeLease">;
  /** Read current scoped entitlements and tool requirements from the authenticated run and policy. */
  policy(use: DelegatedUse): IdJagToolPolicy | undefined;
  identityAssertion(use: DelegatedUse): Promise<Secret>;
  replay: ReplayCache;
  /** Privileged gateway sink. Dispatch use.tool at use.resource with guarded DNS-pinned
   * transport. Input contains tool arguments only. Begin the call synchronously and
   * return only the tool result. Deferred retries must re-enter the broker. */
  dispatch(use: DelegatedUse, input: Input, token: Secret): Promise<Output>;
  transport?: OutboundTransport;
  now?: () => number;
}
