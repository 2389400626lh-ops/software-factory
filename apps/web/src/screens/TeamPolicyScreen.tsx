/**
 * Team policy (`/policy`, ADR-0019): what every run on this coordinator is held to. Everyone reads
 * it; admins change it. Solo mode has none, and says so.
 */
import { PolicyEditor, PolicyRead } from "../components/team/TeamPolicyView.tsx";
import { EmptyState } from "../components/ui/empty-state.tsx";
import { Skeleton } from "../components/ui/skeleton.tsx";
import { toast } from "../components/ui/toaster.tsx";
import { useFactory, useNode, useTeamPolicy, useViewer } from "../data/react.tsx";
import { mayEditPolicy, whyNotEditPolicy } from "../model/team-policy.ts";

export function TeamPolicyScreen() {
  const { client } = useFactory();
  const viewer = useViewer();
  const node = useNode();
  const policy = useTeamPolicy();
  const edit = mayEditPolicy(viewer, node);
  return (
    <div className="sf-page sf-team-policy">
      <header className="sf-page__head">
        <h1>Team policy</h1>
        <span className="sf-muted">The floors every repository's workflows are held to</span>
      </header>
      {viewer.mode !== "team" ? (
        <EmptyState
          title="This factory runs solo"
          text="Solo mode has no team policy: the repository's own configuration is the whole policy. A team starts at no policy, and its admins set one."
          tall
        />
      ) : policy.error && !policy.data ? (
        <EmptyState title="Couldn't load the team policy" text={policy.error} tall />
      ) : !policy.data ? (
        <Skeleton height={220} />
      ) : (
        <div className="sf-stack">
          <PolicyRead current={policy.data} />
          {edit ? (
            <PolicyEditor
              key={policy.data.version}
              current={policy.data}
              {...(client.previewTeamPolicy && { onPreview: client.previewTeamPolicy })}
              onSave={async (put) => {
                const r = await client.putTeamPolicy(put);
                if (r.ok) {
                  toast.success(
                    r.value.version === put.expect
                      ? "Nothing changed: it is the policy already"
                      : `Saved as version ${r.value.version}`,
                  );
                  policy.reload();
                }
                return r;
              }}
            />
          ) : (
            <p className="sf-muted" data-policy-read-only>
              {whyNotEditPolicy(viewer, node)}
            </p>
          )}
        </div>
      )}
    </div>
  );
}
