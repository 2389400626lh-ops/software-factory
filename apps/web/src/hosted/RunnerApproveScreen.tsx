import { useState } from "react";
import { Button } from "../components/ui/button.tsx";
import { Card, CardContent, CardHeader } from "../components/ui/card.tsx";
import { Select } from "../components/ui/select.tsx";
import { TextField } from "../components/ui/text-field.tsx";
import { canStartHostedWork, type HostedClient, type WorkspaceSummary } from "./client.ts";
import { useHostedAction } from "./context.tsx";

export function runnerApprovalCode(path: string, search: string) {
  if (path === "/runner/approve" || path === "/runner/approve/") {
    return new URLSearchParams(search).get("code") ?? "";
  }
}

export async function approveDevice(
  client: HostedClient,
  workspaceId: string,
  code: string,
  name: string,
) {
  const normalized = code.toUpperCase().replace(/[\s-]/g, "");
  if (!/^[A-HJ-NP-Z2-9]{8}$/.test(normalized)) {
    throw new Error("Enter the device code shown in your terminal.");
  }
  const userCode = `${normalized.slice(0, 4)}-${normalized.slice(4)}`;
  return client.approveRunnerDevice(workspaceId, {
    userCode,
    ...(name.trim() && { name: name.trim() }),
  });
}

export default function RunnerApproveScreen({
  client,
  initialCode,
  workspaces,
  activeWorkspaceId,
}: {
  client: HostedClient;
  initialCode: string;
  workspaces: WorkspaceSummary[];
  activeWorkspaceId?: string;
}) {
  const eligible = workspaces.filter(({ role }) => canStartHostedWork(role));
  const [workspaceId, setWorkspaceId] = useState(
    eligible.find(({ id }) => id === activeWorkspaceId)?.id ?? eligible[0]?.id ?? "",
  );
  const [code, setCode] = useState(initialCode);
  const [name, setName] = useState("");
  const [approvedWorkspace, setApprovedWorkspace] = useState<string>();
  const action = useHostedAction();

  return (
    <main className="sf-page sf-hosted-entry">
      <Card className="sf-card">
        <CardHeader>
          <h1 className="ui-crd__title">Approve a runner</h1>
        </CardHeader>
        <CardContent>
          {approvedWorkspace ? (
            <div role="status">
              <p>Runner approved — you can return to your terminal.</p>
              <p className="sf-muted">Connected workspace: {approvedWorkspace}</p>
            </div>
          ) : eligible.length === 0 ? (
            <p role="alert">A workspace owner, admin, or maintainer must approve this runner.</p>
          ) : (
            <form
              className="sf-form"
              onSubmit={(event) => {
                event.preventDefault();
                if (action.busy || !workspaceId || !code.trim()) return;
                void action.run(async () => {
                  const result = await approveDevice(client, workspaceId, code, name);
                  setApprovedWorkspace(result.workspaceName);
                });
              }}
            >
              <p className="sf-muted">
                Confirm that the code matches the one shown in your terminal.
              </p>
              <TextField
                label="Device code"
                placeholder="XXXX-XXXX"
                value={code}
                onChange={(event) => setCode(event.target.value)}
                autoCapitalize="characters"
                autoComplete="off"
                spellCheck={false}
                maxLength={32}
                disabled={action.busy}
                required
              />
              <Select
                label="Workspace"
                value={workspaceId}
                onChange={setWorkspaceId}
                options={eligible.map(({ id, name, slug }) => ({
                  value: id,
                  label: name,
                  description: slug,
                }))}
                disabled={action.busy}
              />
              <TextField
                label="Runner name"
                optional
                value={name}
                onChange={(event) => setName(event.target.value)}
                maxLength={64}
                disabled={action.busy}
              />
              {action.error && (
                <p className="sf-hosted-error" role="alert">
                  {action.error}
                </p>
              )}
              <Button type="submit" disabled={action.busy || !workspaceId || !code.trim()}>
                Approve runner
              </Button>
            </form>
          )}
        </CardContent>
      </Card>
    </main>
  );
}
