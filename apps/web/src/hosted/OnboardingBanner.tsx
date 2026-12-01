import { Link } from "@tanstack/react-router";
import { useState } from "react";
import { Button } from "@/components/ui/button";
import { missingSetupSteps } from "./client.ts";
import { useHostedWorkspace } from "./context.tsx";

export function OnboardingBanner() {
  const { workspace } = useHostedWorkspace();
  const [dismissed, setDismissed] = useState(false);
  if (dismissed || missingSetupSteps(workspace).length === 0) return null;
  return (
    <aside className="sf-hosted-banner" aria-label="Workspace onboarding">
      <ol>
        <li>
          Workspace{" "}
          <span role="img" aria-label="complete">
            ✓
          </span>
        </li>
        <li>
          {workspace.modelKeyCount ? (
            <>
              Model key{" "}
              <span role="img" aria-label="complete">
                ✓
              </span>
            </>
          ) : (
            <Link to="/setup">Add model key</Link>
          )}
        </li>
        <li>
          {workspace.repoCount ? (
            <>
              Repository{" "}
              <span role="img" aria-label="complete">
                ✓
              </span>
            </>
          ) : (
            <Link to="/setup">Connect repo</Link>
          )}
        </li>
        <li>Run first task</li>
      </ol>
      <Button size="sm" variant="ghost" onClick={() => setDismissed(true)}>
        Dismiss
      </Button>
    </aside>
  );
}
