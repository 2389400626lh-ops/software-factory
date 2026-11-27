/**
 * A factory server answered, but not to us (ADR-0015, ADR-0013): no `factory login` session, a
 * worker node, or a replica still copying the coordinator's history (503 `replica_syncing`).
 * Shown instead of the app, never with demo data in its place: at the first request (GET health
 * refused), at the second (GET me refused), or later, when an open app loses its session
 * (`RefusalGate`). A replica that is still copying is asked again every few seconds, and the page
 * reloads once it holds the whole history.
 */
import type { AccessError, HealthResponse } from "@agentrail/contracts";
import { type ReactNode, useEffect, useSyncExternalStore } from "react";
import { accessMessage, replicaBanner } from "../../model/access.ts";
import { EmptyState } from "../ui/empty-state.tsx";

/** How often a replica still copying history is asked whether it is done. */
export const COPYING_POLL_MS = 5_000;

export function refusedText(
  access: AccessError,
  health: HealthResponse | undefined,
  now: number,
): { title: string; text: string; coordinator?: string } {
  const banner = replicaBanner(health?.node, now);
  const coordinator = access.coordinator?.url ?? banner?.coordinator?.url;
  const where = coordinator ? { coordinator } : {};
  switch (access.code) {
    case "replica_syncing":
      return {
        title: "Still copying history from the coordinator",
        text: "This replica serves nothing until it holds the coordinator's whole history, so nothing it showed could be partial. This page opens by itself once it does. Read from the coordinator meanwhile.",
        ...where,
      };
    case "unauthenticated":
      return {
        title: "Sign in to this factory",
        text: "This factory runs as a team, and this browser has no session. On the factory's machine, run “factory login”: it opens this page signed in as its owner. Over the tailnet you are known by your tailnet login, once an admin adds you.",
        ...where,
      };
    case "read_only_replica":
      return { title: "A read-only replica", text: accessMessage(access), ...where };
    default:
      return { title: "This factory refused the request", text: accessMessage(access), ...where };
  }
}

export function AccessRefused({
  access,
  health,
  stillCopying,
  reload,
  now = Date.now(),
}: {
  access: AccessError;
  /** GET health's answer, when the server gave one (it may refuse that too) */
  health?: HealthResponse | undefined;
  /**
   * Is the replica still copying? (`stillCopying` in http-client.ts.) `false` reloads the page:
   * the baseline is complete, or the refusal changed.
   */
  stillCopying?: () => Promise<boolean | undefined>;
  reload?: () => void;
  now?: number;
}) {
  const copying = access.code === "replica_syncing";
  useEffect(() => {
    if (!copying || !stillCopying || !reload) return;
    const t = setInterval(() => {
      void stillCopying().then(
        (still) => {
          if (still === false) reload();
        },
        () => {},
      );
    }, COPYING_POLL_MS);
    return () => clearInterval(t);
  }, [copying, stillCopying, reload]);
  const { title, text, coordinator } = refusedText(access, health, now);
  return (
    <main className="sf-refused" data-refused={access.code}>
      <EmptyState
        title={title}
        text={text}
        tall
        action={
          coordinator ? (
            <a href={coordinator} className="sf-link">
              Open the coordinator
            </a>
          ) : undefined
        }
      />
      {health?.node && (
        <p className="sf-muted sf-refused__node">
          {health.node.role} <code>{health.node.id}</code> · v{health.version}
        </p>
      )}
    </main>
  );
}

/** What `RefusalGate` watches: `HttpClient.refusal` and `subscribeRefusal`. */
export type RefusalSource = {
  refusal(): AccessError | undefined;
  subscribeRefusal(listener: (access: AccessError) => void): () => void;
};

/**
 * The app, until a request is refused in a way that ends access (a lost session, ADR-0015): then
 * the refused page in its place, so nothing read before stays on screen.
 */
export function RefusalGate({
  source,
  health,
  stillCopying,
  reload,
  children,
}: {
  source: RefusalSource;
  health?: HealthResponse | undefined;
  stillCopying?: () => Promise<boolean | undefined>;
  reload?: () => void;
  children?: ReactNode;
}) {
  const access = useSyncExternalStore(
    (onChange) => source.subscribeRefusal(onChange),
    source.refusal,
    source.refusal,
  );
  if (!access) return <>{children}</>;
  return (
    <AccessRefused
      access={access}
      health={health}
      {...(stillCopying ? { stillCopying } : {})}
      {...(reload ? { reload } : {})}
    />
  );
}
