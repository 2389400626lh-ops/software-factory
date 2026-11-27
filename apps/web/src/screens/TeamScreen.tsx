/**
 * Team (ADR-0015): who is in this factory, the roles each holds, the groups, and the identities
 * of each person for those who may see them. Solo mode has no team, and says so.
 */
import { TeamView } from "@/components/team/TeamView";
import { EmptyState } from "@/components/ui/empty-state";
import { Skeleton } from "@/components/ui/skeleton";
import { useDirectory, useViewer } from "@/data/react";

export function TeamScreen() {
  const viewer = useViewer();
  const directory = useDirectory();
  return (
    <div className="sf-page sf-team">
      <header className="sf-page__head">
        <h1>Team</h1>
        <span className="sf-muted">Who is in this factory, and what each person may do</span>
      </header>
      {viewer.mode !== "team" ? (
        <EmptyState
          title="This factory runs solo"
          text="There is no team: you are its owner and may do everything. “factory team init” on this machine starts a team."
          tall
        />
      ) : directory.error && !directory.data ? (
        <EmptyState title="Couldn't load the team" text={directory.error} tall />
      ) : !directory.data ? (
        <Skeleton height={220} />
      ) : (
        <TeamView directory={directory.data} viewer={viewer} />
      )}
    </div>
  );
}
