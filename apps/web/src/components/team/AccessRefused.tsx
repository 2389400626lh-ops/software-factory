/**
 * A factory server answered, but not to us (ADR-0015, ADR-0013): no `factory login` session, a
 * worker node, or a replica still copying the coordinator's history (503 `replica_syncing`).
 * Shown instead of the app, never with demo data in its place. A replica that is still copying is
 * asked again every few seconds, and the page reloads once it holds the whole history.
 */
import type { AccessError, HealthResponse } from "@agentrail/contracts";
import { useEffect } from "react";
import { accessMessage, replicaBanner } from "../../model/access.ts";
import { EmptyState } from "../ui/empty-state.tsx";

/** How often a replica still copying history is asked whether it is done. */
export const COPYING_POLL_MS = 5_000;

export function refusedText(
  access: AccessError,
  health: HealthResponse,
  now: number,
): { title: string; text: string; coordinator?: string } {
  const banner = replicaBanner(health.node, now);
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
  fetchHealth,
  reload,
  now = Date.now(),
}: {
  access: AccessError;
  health: HealthResponse;
  /** GET health again; resolves to its node's baseline */
  fetchHealth?: () => Promise<HealthResponse | undefined>;
  reload?: () => void;
  now?: number;
}) {
  const copying = access.code === "replica_syncing";
  useEffect(() => {
    if (!copying || !fetchHealth || !reload) return;
    const t = setInterval(() => {
      void fetchHealth().then(
        (h) => {
          if (h?.node?.baseline === "complete") reload();
        },
        () => {},
      );
    }, COPYING_POLL_MS);
    return () => clearInterval(t);
  }, [copying, fetchHealth, reload]);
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
      {health.node && (
        <p className="sf-muted sf-refused__node">
          {health.node.role} <code>{health.node.id}</code> · v{health.version}
        </p>
      )}
    </main>
  );
}
