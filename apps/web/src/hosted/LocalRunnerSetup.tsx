import { type FormEvent, useEffect, useId, useState } from "react";
import { Badge, type BadgeTone } from "../components/ui/badge.tsx";
import { Button } from "../components/ui/button.tsx";
import { Card, CardContent, CardHeader } from "../components/ui/card.tsx";
import { SegmentedControl } from "../components/ui/segmented-control.tsx";
import { TextField } from "../components/ui/text-field.tsx";
import { toast } from "../components/ui/toaster.tsx";
import {
  canStartHostedWork,
  type HostedClient,
  type LocalRunnerView,
  type RunnerSetupCommands,
} from "./client.ts";
import { useHostedAction, useHostedWorkspace, useWorkspaceQuery } from "./context.tsx";

const readRunners = async (client: HostedClient, id: string) => (await client.runners(id)).runners;
const statusTone: Record<LocalRunnerView["status"], BadgeTone> = {
  online: "success",
  pending: "warning",
  offline: "neutral",
};

const setupTabs = [
  { value: "unix", label: "macOS / Linux" },
  { value: "windows", label: "Windows" },
  { value: "docker", label: "Docker / Sandbox" },
] as const;
type SetupTab = (typeof setupTabs)[number]["value"];

export function detectRunnerPlatform(nav: Pick<Navigator, "platform" | "userAgent">): {
  tab: SetupTab;
  mac: boolean;
} {
  const { platform, userAgent } = nav;
  if (/Android|iPhone|iPad|iPod|CrOS/i.test(userAgent)) return { tab: "unix", mac: false };
  if (/^Win/i.test(platform) || /\bWindows\b/i.test(userAgent))
    return { tab: "windows", mac: false };
  const mac = /^Mac/i.test(platform) || /\bMacintosh\b/i.test(userAgent);
  if (mac || /\bLinux\b/i.test(`${platform} ${userAgent}`)) return { tab: "unix", mac };
  return { tab: "unix", mac: false };
}

export function RunnerSetupInstructions({
  commands,
  tab,
  mac,
  status,
  onTabChange,
}: {
  commands: RunnerSetupCommands;
  tab: SetupTab;
  mac: boolean;
  status?: LocalRunnerView["status"];
  onTabChange: (next: SetupTab) => void;
}) {
  const panel = useId();
  const platform = setupTabs.find(({ value }) => value === tab)?.label;
  const checkedIn = status === "online";
  return (
    <>
      {mac && (
        <div className="sf-hosted-actions">
          <a className="ui-button" data-variant="primary" data-size="md" href={commands.macAppUrl}>
            Open in Agentrail Mac App
          </a>
          <p className="sf-muted">Works when the Agentrail Mac app is installed.</p>
        </div>
      )}
      <SegmentedControl
        kind="tabs"
        aria-label="Runner setup platform"
        value={tab}
        onChange={onTabChange}
        options={setupTabs.map((option) => ({ ...option, controls: panel }))}
      />
      <div id={panel} role="tabpanel" aria-label={platform}>
        <p className="sf-muted">
          {tab === "docker" ? (
            <>
              Build the runner image in the Software Factory checkout first with{" "}
              <code>docker build -f Dockerfile.runner -t agentrail-factory-runner:local .</code>.
            </>
          ) : (
            <>
              Use a terminal with the Software Factory <code>factory</code> CLI installed. Leave it
              open while the runner is active.
            </>
          )}
        </p>
        <TextField
          key={tab}
          label={tab === "windows" ? "PowerShell 7 command" : "Terminal command"}
          value={commands[tab]}
          readOnly
          copyable
        />
      </div>
      <p className="sf-muted">The setup token can be used once and expires after 10 minutes.</p>
      {status !== undefined && (
        <p className="sf-hosted-runner-status" data-online={checkedIn} role="status">
          <span aria-hidden="true" />
          {checkedIn ? "Runner checked in" : "Waiting for runner check-in…"}
        </p>
      )}
    </>
  );
}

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
  const [name, setName] = useState("local-runner");
  const [platform] = useState(() => detectRunnerPlatform(navigator));
  const [tab, setTab] = useState(platform.tab);
  const [setup, setSetup] = useState<{ runnerId: string; commands: RunnerSetupCommands }>();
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
      const { runner, setupCommands } = await client.createRunner(id, { name: name.trim() });
      setData((current) => [...(current ?? []).filter((item) => item.id !== runner.id), runner]);
      setSetup({ runnerId: runner.id, commands: setupCommands });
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
        action={onlineCount > 0 ? <Badge tone="success">{onlineCount} online</Badge> : undefined}
      />
      <CardContent>
        {onlineCount > 0 ? (
          <p className="sf-hosted-runner-ready" role="status">
            <strong>Local runner online</strong> — tasks run directly on your machine with real
            Docker gates.
          </p>
        ) : (
          <p className="sf-muted">
            Run Claude Code or Codex tasks and verification gates on your own machine. The runner
            connects to this workspace over HTTPS.
          </p>
        )}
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
                  {runner.capabilities.version && (
                    <Badge>Version {runner.capabilities.version}</Badge>
                  )}
                  {runner.capabilities.arch && <Badge>{runner.capabilities.arch}</Badge>}
                  {runner.capabilities.isolation && (
                    <Badge>{runner.capabilities.isolation} isolation</Badge>
                  )}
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
              placeholder="local-runner"
              maxLength={64}
              onChange={(event) => setName(event.target.value)}
              disabled={action.busy || Boolean(setup)}
              required
            />
            <div className="sf-hosted-actions">
              <Button type="submit" disabled={busy || !runners || !name.trim() || Boolean(setup)}>
                Generate setup command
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
            {setupRunner && (
              <Badge tone={statusTone[setupRunner.status]}>{setupRunner.status}</Badge>
            )}
            <RunnerSetupInstructions
              commands={setup.commands}
              tab={tab}
              mac={platform.mac}
              status={setupRunner?.status ?? "pending"}
              onTabChange={setTab}
            />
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
