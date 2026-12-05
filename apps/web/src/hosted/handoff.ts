interface WebRunHandoff {
  workspaceId?: string;
  runId: string;
}

export function parseWebRunHandoff(pathname: string): WebRunHandoff | undefined {
  const [, workspaceId, runId] =
    /^\/(?:web\/)?workspaces\/([A-Za-z0-9_-]{1,128})\/runs\/(r_[A-Za-z0-9]{1,40})$/.exec(
      pathname,
    ) ?? [];
  if (workspaceId && runId) return { workspaceId, runId };
  const [, activeRunId] = /^\/web\/runs\/(r_[A-Za-z0-9]{1,40})$/.exec(pathname) ?? [];
  if (activeRunId) return { runId: activeRunId };
}

export function resolveWebRunHandoff(
  { workspaceId, runId }: WebRunHandoff,
  memberships: readonly { id: string }[],
  activeWorkspaceId: string | undefined,
):
  | { status: "workspace_unavailable" }
  | { status: "ready"; path: string; workspaceToSelect?: string } {
  if (workspaceId && !memberships.some(({ id }) => id === workspaceId)) {
    return { status: "workspace_unavailable" };
  }
  return {
    status: "ready",
    path: `/runs/${runId}`,
    ...(workspaceId && activeWorkspaceId !== workspaceId ? { workspaceToSelect: workspaceId } : {}),
  };
}
