import { RouterProvider } from "@tanstack/react-router";
import { lazy, Suspense, useCallback, useEffect, useState, useSyncExternalStore } from "react";
import { Button } from "@/components/ui/button";
import { Loading } from "@/components/ui/skeleton";
import { type Connected, connectHttpClient, type HttpClient } from "@/data/http-client";
import { FactoryProvider, NodeProvider } from "@/data/react";
import type { SelectEnv } from "@/data/select";
import { router } from "../router.tsx";
import { createHostedClient, type HostedSessionResponse } from "./client.ts";
import { HostedContext, type ResourceCount, useHostedAction } from "./context.tsx";
import "./hosted.css";

const HostedAuthScreen = lazy(() => import("./HostedAuthScreen.tsx"));
const CreateWorkspaceScreen = lazy(() => import("./CreateWorkspaceScreen.tsx"));

type FactoryEnv = Pick<SelectEnv, "fetch" | "EventSource">;

// A new document discards run data, pending queries and SSE connections from the old workspace.
const openApp = (path: string) => window.location.replace(path);

function parseWebRunHandoff(pathname: string): { workspaceId?: string; runId: string } | undefined {
  const withWorkspace =
    /^\/(?:web\/)?workspaces\/([A-Za-z0-9_-]{1,128})\/runs\/(r_[A-Za-z0-9]{1,40})$/.exec(pathname);
  if (withWorkspace) return { workspaceId: withWorkspace[1]!, runId: withWorkspace[2]! };
  const activeOnly = /^\/web\/runs\/(r_[A-Za-z0-9]{1,40})$/.exec(pathname);
  if (activeOnly) return { runId: activeOnly[1]! };
  return undefined;
}

export function HostedGate({ initial, env }: { initial: HostedSessionResponse; env: FactoryEnv }) {
  const [client] = useState(() => createHostedClient(env.fetch));
  const [workspace, setWorkspace] = useState(initial.activeWorkspace);
  const [creating, setCreating] = useState(false);
  const [handoff] = useState(() => parseWebRunHandoff(window.location.pathname));
  const [handoffError, setHandoffError] = useState<string | null>(null);
  const updateCount = useCallback((kind: ResourceCount, count: number) => {
    setWorkspace((current) =>
      current && current[kind] !== count ? { ...current, [kind]: count } : current,
    );
  }, []);
  const selectWorkspace = async (id: string) => {
    const { workspace: selected } = await client.selectWorkspace(id);
    openApp(selected.modelKeyCount && selected.repoCount ? "/" : "/setup");
  };
  const signOut = async () => {
    await client.logout();
    openApp("/");
  };

  useEffect(() => {
    if (!handoff || !initial.user) return;
    if (
      handoff.workspaceId &&
      !initial.workspaces.some((row) => row.id === handoff.workspaceId)
    ) {
      setHandoffError("You do not have access to this workspace or it is unavailable.");
      return;
    }
    let active = true;
    const runPath = `/runs/${handoff.runId}`;
    const targetWorkspace =
      handoff.workspaceId && workspace?.id !== handoff.workspaceId
        ? handoff.workspaceId
        : undefined;
    void (async () => {
      try {
        if (targetWorkspace) await client.selectWorkspace(targetWorkspace);
        if (active) openApp(runPath);
      } catch {
        if (active) {
          setHandoffError("Could not switch to the requested workspace. Please try again.");
        }
      }
    })();
    return () => {
      active = false;
    };
  }, [client, handoff, initial.user, initial.workspaces, workspace?.id]);

  if (!initial.user) {
    return (
      <Suspense fallback={<HostedLoading />}>
        <HostedAuthScreen
          client={client}
          providers={initial.ssoProviders}
          onSignedIn={() => {
            // Preserve links to a run across sign-in. The gate still handles first-workspace setup.
            window.location.reload();
          }}
        />
      </Suspense>
    );
  }
  if (handoffError) {
    return (
      <div className="sf-page" style={{ padding: 24 }}>
        <h2>Workspace unavailable</h2>
        <p>{handoffError}</p>
        <Button onClick={() => openApp("/")}>Return to Inbox</Button>
      </div>
    );
  }
  if (handoff) return <HostedLoading />;
  if (!workspace || creating) {
    return (
      <Suspense fallback={<HostedLoading />}>
        <CreateWorkspaceScreen
          client={client}
          user={initial.user}
          workspaces={initial.workspaces}
          onCreate={() => openApp("/setup")}
          onSelect={selectWorkspace}
          onSignOut={signOut}
          onCancel={workspace ? () => setCreating(false) : undefined}
        />
      </Suspense>
    );
  }

  return (
    <HostedContext.Provider
      value={{
        client,
        workspace,
        workspaces: initial.workspaces,
        user: initial.user,
        executorMode: initial.executorMode,
        updateCount,
        createWorkspace: () => setCreating(true),
        selectWorkspace,
        signOut,
      }}
    >
      <HostedFactory env={env} onSignOut={signOut} />
    </HostedContext.Provider>
  );
}

function HostedLoading() {
  return <Loading className="sf-page" label="Connecting to your workspace" />;
}

function HostedFactory({ env, onSignOut }: { env: FactoryEnv; onSignOut: () => Promise<void> }) {
  const [connection, setConnection] = useState<Connected>();
  const [attempt, setAttempt] = useState(0);
  // biome-ignore lint/correctness/useExhaustiveDependencies: Retry reconnects to the workspace with the same browser settings.
  useEffect(() => {
    let current = true;
    let connected: Connected | undefined;
    const { fetch, EventSource } = env;
    if (!EventSource) return;
    void connectHttpClient({ fetch, EventSource }).then((result) => {
      connected = result;
      if (current) setConnection(result);
      else if (result.ok) result.client.close();
    });
    return () => {
      current = false;
      if (connected?.ok) connected.client.close();
    };
  }, [env, attempt]);

  if (env.EventSource && !connection) return <HostedLoading />;
  if (!connection?.ok) {
    return (
      <ConnectionProblem
        message={connection?.error ?? "This browser does not support event streams."}
        onSignOut={onSignOut}
        onRetry={
          env.EventSource
            ? () => {
                setConnection(undefined);
                setAttempt((n) => n + 1);
              }
            : undefined
        }
      />
    );
  }
  return (
    <ConnectedWorkspace
      client={connection.client}
      version={connection.health.version}
      onSignOut={onSignOut}
    />
  );
}

function ConnectedWorkspace({
  client,
  version,
  onSignOut,
}: {
  client: HttpClient;
  version: string;
  onSignOut: () => Promise<void>;
}) {
  const refusal = useSyncExternalStore(client.subscribeRefusal, client.refusal, client.refusal);
  if (refusal) {
    return (
      <ConnectionProblem
        message="Reload the page to reconnect to your workspace."
        onRetry={() => window.location.reload()}
        onSignOut={onSignOut}
      />
    );
  }
  return (
    <FactoryProvider client={client} serverVersion={version}>
      <NodeProvider>
        <RouterProvider router={router} />
      </NodeProvider>
    </FactoryProvider>
  );
}

function ConnectionProblem({
  message,
  onRetry,
  onSignOut,
}: {
  message: string;
  onRetry?: () => void;
  onSignOut: () => Promise<void>;
}) {
  const action = useHostedAction();
  return (
    <main className="sf-page sf-hosted-entry">
      <h1>Couldn't open your workspace</h1>
      <p className="sf-muted">{message}</p>
      <div className="sf-hosted-actions">
        {onRetry && (
          <Button disabled={action.busy} onClick={onRetry}>
            Try again
          </Button>
        )}
        <Button
          variant="secondary"
          disabled={action.busy}
          onClick={() => void action.run(onSignOut)}
        >
          Sign out
        </Button>
      </div>
      {action.error && <p role="alert">{action.error}</p>}
    </main>
  );
}
