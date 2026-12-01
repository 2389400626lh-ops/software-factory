import { Link } from "@tanstack/react-router";
import { Button } from "@/components/ui/button";
import { useHostedAction, useHostedWorkspace } from "./context.tsx";

export function WorkspaceSwitcher() {
  const { workspace, workspaces, user, createWorkspace, selectWorkspace, signOut } =
    useHostedWorkspace();
  const action = useHostedAction();
  return (
    <div className="sf-hosted-switcher">
      <label className="sf-form__select">
        <span>Workspace</span>
        <select
          value={workspace.id}
          disabled={action.busy}
          onChange={(e) => {
            const id = e.target.value;
            void action.run(() => selectWorkspace(id));
          }}
        >
          {workspaces.map((item) => (
            <option key={item.id} value={item.id}>
              {item.name}
            </option>
          ))}
        </select>
      </label>
      <span className="sf-muted">{user.email}</span>
      <div className="sf-hosted-actions">
        <Button size="sm" variant="secondary" disabled={action.busy} onClick={createWorkspace}>
          + New workspace
        </Button>
        <Link className="sf-link" to="/setup">
          Setup
        </Link>
      </div>
      <div>
        <Button
          size="sm"
          variant="ghost"
          disabled={action.busy}
          onClick={() => void action.run(signOut)}
        >
          Sign out
        </Button>
      </div>
      {action.error && (
        <p className="sf-hosted-error" role="alert">
          {action.error}
        </p>
      )}
    </div>
  );
}
