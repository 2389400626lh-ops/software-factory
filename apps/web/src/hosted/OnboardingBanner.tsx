import { Link } from "@tanstack/react-router";
import { useState } from "react";
import { Button } from "@/components/ui/button";
import { missingSetupSteps } from "./client.ts";
import { useHostedWorkspace } from "./context.tsx";

export function OnboardingBanner() {
  const { workspace } = useHostedWorkspace();
  const [dismissed, setDismissed] = useState(false);
  const missing = missingSetupSteps(workspace);
  if (dismissed || missing.length === 0) return null;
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
          {missing.includes("model key") ? (
            <Link to="/setup">Add a credential or connect a local runner</Link>
          ) : (
            <>
              {workspace.modelKeyCount > 0 ? "Model credential" : "Local runner"}{" "}
              <span role="img" aria-label="complete">
                ✓
              </span>
            </>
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
