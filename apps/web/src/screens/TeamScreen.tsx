/**
 * Team (ADR-0015): who is in this factory, the roles each holds, the groups, and the identities
 * of each person for those who may see them. Solo mode has no team, and says so.
 */
import type { DirectoryCommand, DirectoryResponse } from "@agentrail/contracts";
import { useState } from "react";
import { Section } from "@/components/bits";
import { TeamView } from "@/components/team/TeamView";
import { Button } from "@/components/ui/button";
import { EmptyState } from "@/components/ui/empty-state";
import { Select } from "@/components/ui/select";
import { Skeleton } from "@/components/ui/skeleton";
import { Switch } from "@/components/ui/switch";
import { TextField } from "@/components/ui/text-field";
import { toast } from "@/components/ui/toaster";
import type { FactoryClient } from "@/data/client";
import { useDirectory, useFactory, useNode, useViewer } from "@/data/react";
import { isReplica, may } from "@/model/access";

export function TeamScreen() {
  const { client } = useFactory();
  const viewer = useViewer();
  const node = useNode();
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
        <div className="sf-stack">
          <TeamView directory={directory.data} viewer={viewer} />
          {!isReplica(node) && may(viewer, "directory.manage") && client.changeDirectory && (
            <DirectoryControls
              directory={directory.data}
              send={client.changeDirectory}
              reload={directory.reload}
            />
          )}
          {!isReplica(node) &&
            may(viewer, "nodes.manage") &&
            client.mintNodeToken &&
            client.forgetNode && (
              <NodeControls mint={client.mintNodeToken} forget={client.forgetNode} />
            )}
        </div>
      )}
    </div>
  );
}

function DirectoryControls({
  directory,
  send,
  reload,
}: {
  directory: DirectoryResponse;
  send: NonNullable<FactoryClient["changeDirectory"]>;
  reload: () => void;
}) {
  const [id, setId] = useState("");
  const [draft, setDraft] = useState<string>();
  const [busy, setBusy] = useState(false);
  const user = directory.users.find((u) => u.id === id);
  const displayName = (draft ?? user?.displayName ?? "").trim();
  const defaultViewer = directory.defaultRole === "viewer";
  async function change(command: DirectoryCommand, message: string) {
    setBusy(true);
    const result = await send(command);
    setBusy(false);
    if (!result.ok) {
      toast.error(result.error);
      return;
    }
    toast.success(message);
    reload();
  }
  return (
    <Section title="Directory settings">
      <div className="sf-stack">
        <Select
          label="Directory member"
          options={directory.users.map((u) => ({
            value: u.id,
            label: u.displayName ?? u.id,
            description: u.status === "deactivated" ? `${u.id} · deactivated` : u.id,
          }))}
          value={id}
          disabled={busy}
          onChange={(value) => {
            setId(value);
            setDraft(undefined);
          }}
        />
        {user && (
          <>
            <TextField
              label="Display name"
              value={draft ?? user.displayName ?? ""}
              maxLength={200}
              disabled={busy}
              onChange={(event) => setDraft(event.target.value)}
            />
            <div className="sf-row-actions">
              <Button
                disabled={busy || !displayName || displayName === user.displayName}
                onClick={() =>
                  void change({ kind: "update_user", id, displayName }, "Display name updated")
                }
              >
                Save display name
              </Button>
              {user.status === "deactivated" && (
                <Button
                  disabled={busy}
                  onClick={() => void change({ kind: "reactivate_user", id }, "User reactivated")}
                >
                  Reactivate user
                </Button>
              )}
            </div>
          </>
        )}
        <Switch
          label="Give unlisted tailnet users viewer access"
          checked={defaultViewer}
          disabled={busy}
          onChange={(event) =>
            void change(
              { kind: "set_default_role", role: event.target.checked ? "viewer" : null },
              event.target.checked
                ? "Default viewer access enabled"
                : "Default viewer access cleared",
            )
          }
        />
      </div>
    </Section>
  );
}

function NodeControls({
  mint,
  forget,
}: {
  mint: NonNullable<FactoryClient["mintNodeToken"]>;
  forget: NonNullable<FactoryClient["forgetNode"]>;
}) {
  const [pools, setPools] = useState("");
  const [tags, setTags] = useState("");
  const [id, setId] = useState("");
  const [token, setToken] = useState<string>();
  const [busy, setBusy] = useState(false);
  const list = (value: string) =>
    value
      .split(",")
      .map((item) => item.trim())
      .filter(Boolean);
  async function invite() {
    setBusy(true);
    setToken(undefined);
    const result = await mint({ role: "replica", pools: list(pools), tags: list(tags) });
    setBusy(false);
    if (result.ok) setToken(result.value.token);
    else toast.error(result.error);
  }
  async function forgetBinding() {
    setBusy(true);
    const result = await forget(id.trim());
    setBusy(false);
    if (result.ok) {
      toast.success(`Forgot ${id.trim()}`);
      setId("");
    } else toast.error(result.error);
  }
  return (
    <Section title="Node enrollment">
      <div className="sf-stack">
        <TextField
          label="Pools (comma-separated)"
          value={pools}
          disabled={busy}
          onChange={(e) => setPools(e.target.value)}
        />
        <TextField
          label="Tags (comma-separated)"
          value={tags}
          disabled={busy}
          onChange={(e) => setTags(e.target.value)}
        />
        <div className="sf-row-actions">
          <Button disabled={busy} onClick={() => void invite()}>
            Mint replica join token
          </Button>
        </div>
        {token && (
          <TextField label="One-time join token (expires in five minutes)" value={token} readOnly />
        )}
        <TextField
          label="Node ID"
          value={id}
          disabled={busy}
          onChange={(e) => setId(e.target.value)}
        />
        <div className="sf-row-actions">
          <Button
            variant="destructive"
            disabled={busy || !id.trim()}
            onClick={() => void forgetBinding()}
          >
            Forget node
          </Button>
        </div>
      </div>
    </Section>
  );
}
