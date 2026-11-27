/**
 * A blocked run's link to the Connect flow for its server (P2-33), carrying whose grant the run
 * needs (`blocked.connectionScope`, Wave 3b), so the flow starts there (P2-R3c M2).
 */
import { Link } from "@tanstack/react-router";
import type { Scope } from "../../model/connections.ts";

export function ConnectHere({ server, scope }: { server: string; scope: Scope | undefined }) {
  return (
    <p className="sf-blocked__line">
      <Link
        to="/connections"
        search={{ connect: server, ...(scope ? { scope } : {}) }}
        data-connect-here
      >
        Connect {server} here
      </Link>
      . This run needs{" "}
      {scope === "own" ? "its requester's own connection" : "the team's connection"}.
    </p>
  );
}
