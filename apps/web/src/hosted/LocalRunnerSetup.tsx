import { type FormEvent, useEffect, useState } from "react";
import { Badge, type BadgeTone } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader } from "@/components/ui/card";
import { TextField } from "@/components/ui/text-field";
import { toast } from "@/components/ui/toaster";
import { canStartHostedWork, type HostedClient, type LocalRunnerView } from "./client.ts";
import { useHostedAction, useHostedWorkspace, useWorkspaceQuery } from "./context.tsx";

const prerequisites =
  "git clone https://github.com/agentrail-co/software-factory.git && cd software-factory && bun install";
const readRunners = async (client: HostedClient, id: string) => (await client.runners(id)).runners;
const statusTone: Record<LocalRunnerView["status"], BadgeTone> = {
  online: "success",
  pending: "warning",
  offline: "neutral",
};

export function LocalRunnerSetup() {
  const { client, workspace, updateCount } = useHostedWorkspace();
  const { id } = workspace;
  const {
    data: runners,
    setData,
    loading,
    error,
    retry,
  } = useWorkspaceQuery(client, id, readRunners);
  const action = useHostedAction();
  const [name, setName] = useState("my-macbook");
  const [setup, setSetup] = useState<{ runnerId: string; command: string }>();
  const canManage = canStartHostedWork(workspace.role);
  const online = runners?.filter((runner) => runner.status === "online").length;
  const onlineCount = online ?? workspace.onlineRunnerCount ?? 0;
  const busy = action.busy || loading;
  const hasRunners = Boolean(runners?.length);

  useEffect(() => {
    if (online !== undefined) updateCount("onlineRunnerCount", online);
  }, [online, updateCount]);

  useEffect(() => {
    if (busy || error || !hasRunners) return;
    const timer = window.setTimeout(retry, 5000);
    return () => window.clearTimeout(timer);
  }, [busy, error, hasRunners, retry]);

  const generate = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (busy || setup || !runners || !name.trim()) return;
    void action.run(async () => {
      const { runner, setupCommand } = await client.createRunner(id, { name: name.trim() });
      setData((current) => [...(current ?? []).filter((item) => item.id !== runner.id), runner]);
      setSetup({ runnerId: runner.id, command: setupCommand });
      retry();
    });
  };

  const revoke = (runner: LocalRunnerView) => {
    if (busy || !runners) return;
    void action.run(async () => {
      await client.revokeRunner(id, runner.id);
      setData((current) => current?.filter((item) => item.id !== runner.id));
      setSetup((current) => (current?.runnerId === runner.id ? undefined : current));
      retry();
      toast.success("Local runner revoked");
    });
  };

  const refresh = (
    <Button type="button" variant="secondary" disabled={busy} onClick={retry}>
      Refresh status
    </Button>
  );
  const setupRunner = runners?.find((runner) => runner.id === setup?.runnerId);

  return (
    <Card as="section" className="sf-card" id="local-runner">
      <CardHeader
        title="Step 3 · Local runner"
        titleAs="h2"
        action={
          <Badge tone={onlineCount > 0 ? "success" : "info"} role="status">
            {onlineCount > 0 ? `${onlineCount} online` : "Recommended for real repos"}
          </Badge>
        }
      />
      <CardContent>
        <p className="sf-muted">
          Run real Claude Code / Codex tasks and Docker verification gates on your own Mac or Linux
          machine. The runner connects outbound over HTTPS to this server. No port forwarding or
          Tailscale required.
        </p>
        {!runners && loading && <p role="status">Loading local runners…</p>}
        {runners?.length === 0 && <p className="sf-muted">No local runners registered yet.</p>}
        {hasRunners && (
          <ul className="sf-hosted-list">
            {runners?.map((runner) => (
              <li key={runner.id}>
                <div className="sf-hosted-actions">
                  <strong>{runner.name}</strong>
                  <Badge tone={statusTone[runner.status]}>{runner.status}</Badge>
                </div>
                <div className="sf-hosted-actions">
                  {runner.capabilities.claude && <Badge>Claude CLI ✓</Badge>}
                  {runner.capabilities.codex && <Badge>Codex CLI ✓</Badge>}
                  {runner.capabilities.docker && <Badge>Docker ✓</Badge>}
                  {runner.capabilities.os && <Badge>{runner.capabilities.os}</Badge>}
                </div>
                <div className="sf-hosted-actions">
                  <span className="sf-muted">
                    {runner.lastSeenAt ? (
                      <>
                        Last seen{" "}
                        <time dateTime={runner.lastSeenAt}>
                          {new Date(runner.lastSeenAt).toLocaleString()}
                        </time>
                      </>
                    ) : (
                      "No check-in yet"
                    )}
                  </span>
                  {canManage && (
                    <Button
                      size="sm"
                      variant="secondary"
                      disabled={busy}
                      aria-label={`Revoke ${runner.name}`}
                      onClick={() => revoke(runner)}
                    >
                      Revoke
                    </Button>
                  )}
                </div>
              </li>
            ))}
          </ul>
        )}
        {canManage ? (
          <form className="sf-form" onSubmit={generate}>
            <TextField
              label="Runner name"
              value={name}
              placeholder="my-macbook"
              maxLength={64}
              onChange={(event) => setName(event.target.value)}
              disabled={action.busy || Boolean(setup)}
              required
            />
            <div className="sf-hosted-actions">
              <Button type="submit" disabled={busy || !runners || !name.trim() || Boolean(setup)}>
                Generate runner token
              </Button>
              {refresh}
            </div>
          </form>
        ) : (
          refresh
        )}
        {(action.error || error) && (
          <p className="sf-hosted-error" role="alert">
            {action.error || error}
          </p>
        )}
        {setup && (
          <div className="sf-hosted-runner-setup">
            <h3>One-time setup</h3>
            <div className="sf-hosted-actions">
              <Badge tone="warning" className="sf-hosted-runner-warning">
                Copy this command now — the token is shown only once.
              </Badge>
              {setupRunner && (
                <Badge tone={statusTone[setupRunner.status]}>{setupRunner.status}</Badge>
              )}
            </div>
            <TextField label="1. Install prerequisites" value={prerequisites} readOnly copyable />
            <p className="sf-muted">
              Requires Bun ≥ 1.4.5. Skip the clone if you already have the repo. For Claude Pro or
              Max, sign in with <code>claude auth login</code>. For ChatGPT Plus or Pro, use{" "}
              <code>codex login</code>.
            </p>
            <TextField label="2. Start local runner" value={setup.command} readOnly copyable />
            <p className="sf-muted">
              Set <code>--repo-dir</code> to the path to your project and leave the runner running
              to accept work.
            </p>
            <TextField label="Quick test" value={`${setup.command} --dry-run`} readOnly copyable />
            <p className="sf-muted">
              To test connectivity, run the quick test and check for an online status after about
              five seconds. Stop it with Ctrl+C, then use the start command before submitting work.
            </p>
            <div className="sf-hosted-actions">
              {refresh}
              <Button variant="ghost" onClick={() => setSetup(undefined)}>
                Dismiss
              </Button>
            </div>
          </div>
        )}
      </CardContent>
    </Card>
  );
}
