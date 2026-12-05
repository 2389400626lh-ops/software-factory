import {
  type MobileRunLink,
  type MobileWorkspaceSummary,
  parseMobileRunLink,
  parseOpaqueMobilePushPayload,
} from "@agentrail/contracts";

export interface MobileDestination extends MobileRunLink {
  approvalId?: string;
}

export type MobileNavigationInput = { url: string } | { push: unknown };

export function resolveMobileNavigation(
  input: MobileNavigationInput,
  serverOrigin: string,
): MobileDestination | undefined {
  if ("url" in input) return parseMobileRunLink(input.url, serverOrigin);
  const payload = parseOpaqueMobilePushPayload(input.push);
  if (!payload) return;
  const { runId, workspaceId, approvalId } = payload;
  return { runId, workspaceId, ...(approvalId === undefined ? {} : { approvalId }) };
}

export interface PendingNavigation {
  deferNavigation(input: MobileNavigationInput): boolean;
  /** Pass null until sign-in resolves. A signed-in account may have an empty workspace list. */
  consumeDeferredNavigation(
    workspaces: readonly Pick<MobileWorkspaceSummary, "id">[] | null,
  ): MobileDestination | undefined;
  /** Drop the pending destination on logout or cancellation. */
  clear(): void;
}

export function createPendingNavigation(serverOrigin: string): PendingNavigation {
  let destination: MobileDestination | undefined;
  return {
    deferNavigation(input) {
      const next = resolveMobileNavigation(input, serverOrigin);
      if (!next) return false;
      destination = next;
      return true;
    },
    consumeDeferredNavigation(workspaces) {
      if (!destination || workspaces === null) return;
      const next = destination;
      destination = undefined;
      const { workspaceId } = next;
      if (workspaceId !== undefined && !workspaces.some(({ id }) => id === workspaceId)) return;
      return next;
    },
    clear() {
      destination = undefined;
    },
  };
}
