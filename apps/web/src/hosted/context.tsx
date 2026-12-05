import { createContext, useCallback, useContext, useEffect, useState } from "react";
import type {
  HostedClient,
  HostedSessionResponse,
  HostedUser,
  WorkspaceSummary,
} from "./client.ts";

export type ResourceCount = "modelKeyCount" | "repoCount" | "onlineRunnerCount";

type HostedWorkspace = {
  client: HostedClient;
  workspace: WorkspaceSummary;
  workspaces: WorkspaceSummary[];
  user: HostedUser;
  executorMode: HostedSessionResponse["executorMode"];
  updateCount: (kind: ResourceCount, count: number) => void;
  createWorkspace: () => void;
  selectWorkspace: (id: string) => Promise<void>;
  signOut: () => Promise<void>;
};

export const HostedContext = createContext<HostedWorkspace | null>(null);
export const useHosted = () => useContext(HostedContext);

export function useHostedWorkspace() {
  const hosted = useHosted();
  if (!hosted) throw Error("This screen requires a hosted workspace");
  return hosted;
}

export function hostedError(error: unknown) {
  return error instanceof Error ? error.message : "Something went wrong. Try again.";
}

/** Lock a form and its related row actions until the current write finishes. */
export function useHostedAction() {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  return {
    busy,
    error,
    clearError: () => setError(""),
    run: async (write: () => Promise<void>) => {
      setBusy(true);
      setError("");
      try {
        await write();
      } catch (error) {
        setError(hostedError(error));
      } finally {
        setBusy(false);
      }
    },
  };
}

export function useWorkspaceQuery<T>(
  client: HostedClient,
  id: string,
  read: (client: HostedClient, id: string) => Promise<T>,
) {
  const [data, setData] = useState<T>();
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(true);
  const [attempt, setAttempt] = useState(0);
  const retry = useCallback(() => {
    setError("");
    setLoading(true);
    setAttempt((n) => n + 1);
  }, []);
  // biome-ignore lint/correctness/useExhaustiveDependencies: Retry repeats the same resource request.
  useEffect(() => {
    let current = true;
    read(client, id).then(
      (value) => {
        if (current) {
          setData(value);
          setLoading(false);
        }
      },
      (failure: unknown) => {
        if (current) {
          setError(hostedError(failure));
          setLoading(false);
        }
      },
    );
    return () => {
      current = false;
    };
  }, [client, id, read, attempt]);
  return { data, setData, error, loading, retry };
}

export const readModelKeys = async (client: HostedClient, id: string) =>
  (await client.modelKeys(id)).keys;

export const readRepos = async (client: HostedClient, id: string) => (await client.repos(id)).repos;

export const modelProviders = { anthropic: "Anthropic", openai: "OpenAI", gemini: "Gemini" };
