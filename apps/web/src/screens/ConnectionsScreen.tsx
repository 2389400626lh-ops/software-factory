/**
 * Connections: the MCP servers this factory can connect, whether you and the team hold a grant
 * for each, and the Connect flow.
 *
 * Solo mode over the API (P2-F57, on P2-F47's routes): the owner on loopback sees the servers and
 * connects each with one Connect, using `team`, the one grant this machine's runs use; there is no
 * "for me or for the team" choice. The fixture demo keeps Phase 1's placeholder in solo mode.
 *
 * MCP setup (`MCP_SETUP_ROUTES`): whoever may change `.factory/` adds or edits a server here, with
 * the tools each task profile allows on it; a factory with no MCP configured (404) offers the
 * same form instead of a dead end. Each running server shows its per-profile allowlists and a
 * Test connection that lists the tools a run-like identity scoped to a profile sees through the
 * gateway. A replica, a demo or a viewer without the roles sees why they can't add one.
 */
import { useState } from "react";
import { ConnectFlowWith } from "../components/team/ConnectFlow.tsx";
import { McpServerForm, McpTestPanel, ProfileAllowlists } from "../components/team/McpSetup.tsx";
import { Badge } from "../components/ui/badge.tsx";
import { Button } from "../components/ui/button.tsx";
import { Card, CardContent, CardHeader } from "../components/ui/card.tsx";
import { Dialog } from "../components/ui/dialog.tsx";
import { EmptyState } from "../components/ui/empty-state.tsx";
import { Skeleton } from "../components/ui/skeleton.tsx";
import { NO_MCP } from "../data/client.ts";
import { useConnections, useFactory, useMcpSetup, useNode, useViewer } from "../data/react.tsx";
import { replicaText } from "../model/access.ts";
import {
  type Grant,
  mayConnect,
  type Scope,
  type ServerRow,
  serverRows,
  whyNotConnect,
} from "../model/connections.ts";
import type { McpServerSetup, McpSetup } from "../model/mcp-setup.ts";
import { DemoConnectionsScreen } from "./SettingsScreens.tsx";

/**
 * `/connections`: the factory's servers and the Connect flow, in team mode and in solo mode over
 * the API; the solo fixture demo keeps Phase 1's placeholder. `connect` (and `scope`, from a
 * blocked run's link) opens the flow for that server.
 */
export function ConnectionsRoute({
  connect,
  scope,
}: {
  connect?: string | undefined;
  scope?: Scope | undefined;
}) {
  const viewer = useViewer();
  const { client } = useFactory();
  if (viewer.mode !== "team" && client.source === "fixtures") return <DemoConnectionsScreen />;
  return (
    <ConnectionsScreen
      {...(connect ? { initial: connect } : {})}
      {...(connect && scope ? { need: scope } : {})}
    />
  );
}

const when = (at: string | undefined) => {
  if (!at) return "";
  const t = Date.parse(at);
  return Number.isFinite(t) ? ` · since ${new Date(t).toLocaleDateString()}` : "";
};

/** Whose grant runs use on this server (`servers[].grant`), in a person's words. */
const RUNS_USE: Record<Grant, string> = {
  team: "Runs use the team's connection.",
  requester:
    "Runs use their requester's own connection; the team's only for a requester who isn't in the directory.",
};

/** Solo mode: one grant, which every run on this machine uses. */
const SOLO_RUNS_USE = "This machine's runs use this connection.";

function Grants({ row, solo }: { row: ServerRow; solo: boolean }) {
  if (solo) {
    // One grant: the server sends it as both scopes
    const grant = row.team ?? row.own;
    return (
      <span className="sf-conn__grants">
        {grant ? (
          <Badge tone="success" dot data-grant="solo">
            connected{when(grant.connectedAt)}
          </Badge>
        ) : (
          <Badge tone="warning" dot data-grant="none">
            not connected
          </Badge>
        )}
      </span>
    );
  }
  return (
    <span className="sf-conn__grants">
      {row.own ? (
        <Badge tone="success" dot data-grant="own">
          yours{when(row.own.connectedAt)}
        </Badge>
      ) : null}
      {row.team ? (
        <Badge tone="success" dot data-grant="team">
          the team's{when(row.team.connectedAt)}
        </Badge>
      ) : null}
      {!row.own && !row.team ? (
        <Badge tone="warning" dot data-grant="none">
          not connected
        </Badge>
      ) : null}
    </span>
  );
}

/**
 * The factory has no MCP servers: add one here when this viewer may, or say who adds them and
 * where when they can't.
 */
function NoServers({
  solo,
  setup,
  onAdd,
}: {
  solo: boolean;
  setup: McpSetup | undefined;
  onAdd(): void;
}) {
  if (setup?.writable)
    return (
      <EmptyState
        title="No MCP servers configured"
        text={
          <span data-no-mcp>
            Agents can use an MCP server once it is added here and a task profile allows some of its
            tools. The factory keeps the server's OAuth grant; agents only ever see the tools their
            profile names, through the gateway.
          </span>
        }
        action={
          <Button size="sm" onClick={onAdd} data-mcp-add>
            Add MCP server
          </Button>
        }
        tall
      />
    );
  return (
    <EmptyState
      title="No MCP servers configured"
      text={
        solo ? (
          <span data-no-mcp>
            This factory has no MCP servers, so agents can't use any.{" "}
            {setup?.readOnly ? `${setup.readOnly.reason} ` : ""}Add them under{" "}
            <code>integrations.mcp</code> in <code>factory.yaml</code> and restart{" "}
            <code>factory up</code>. Then connect each one here, or with{" "}
            <code>factory connect &lt;server&gt;</code>.
          </span>
        ) : (
          <span data-no-mcp>
            This factory has no MCP servers configured.{" "}
            {setup?.readOnly ? `${setup.readOnly.reason} ` : ""}Its operator adds them under{" "}
            <code>integrations.mcp</code> in <code>factory.yaml</code>.
          </span>
        )
      }
      tall
    />
  );
}

/** Servers saved in factory.yaml that the running gateway doesn't serve yet. */
function Pending({
  servers,
  writable,
  onEdit,
}: {
  servers: McpServerSetup[];
  writable: boolean;
  onEdit(server: McpServerSetup): void;
}) {
  if (!servers.length) return null;
  return (
    <section className="sf-mcp-pending" data-mcp-pending>
      <h2>Saved, waiting for a restart</h2>
      <p className="sf-muted">
        The MCP gateway is set up when <code>factory up</code> starts: restart it to deploy these,
        then connect and test each one.
      </p>
      <ul className="sf-cards">
        {servers.map((s) => (
          <li key={s.id} data-server-pending={s.id}>
            <Card>
              <CardHeader
                title={<code>{s.id}</code>}
                description={s.resource}
                titleAs="h3"
                action={
                  <Badge tone="warning" dot>
                    restart to deploy
                  </Badge>
                }
              />
              {writable ? (
                <CardContent>
                  <Button size="sm" variant="ghost" onClick={() => onEdit(s)}>
                    Edit
                  </Button>
                </CardContent>
              ) : null}
            </Card>
          </li>
        ))}
      </ul>
    </section>
  );
}

/** The screen; `live` stands in for the connections list in tests (no effects on the server). */
export function ConnectionsScreen({
  initial,
  need,
  live,
  mcp,
}: {
  initial?: string;
  /** With `initial`, from a blocked run's link: whose grant that run needs */
  need?: Scope;
  live?: Pick<ReturnType<typeof useConnections>, "data" | "error" | "reload">;
  /** Stands in for the MCP setup in tests */
  mcp?: McpSetup;
}) {
  const viewer = useViewer();
  const node = useNode();
  const loaded = useConnections();
  const list = live ?? loaded;
  const loadedSetup = useMcpSetup();
  const setup = mcp ?? loadedSetup.data;
  // undefined: closed; null: adding a new server; a server: editing it
  const [editing, setEditing] = useState<McpServerSetup | null | undefined>(undefined);
  const [saved, setSaved] = useState<string | undefined>();
  const byId = new Map((setup?.servers ?? []).map((s) => [s.id, s]));
  const solo = viewer.mode !== "team";
  const [open, setOpen] = useState<string | undefined>(initial);
  const [busy, setBusy] = useState(false);
  const canAny = mayConnect(viewer, node, "own") || mayConnect(viewer, node, "team");
  const rows = list.data ? serverRows(list.data) : undefined;
  // Saved in factory.yaml, not yet served by the running gateway
  const pending = (setup?.servers ?? []).filter(
    (s) => s.configured && !s.deployed && !rows?.some((r) => r.name === s.id),
  );
  const none = (list.error === NO_MCP && !list.data) || rows?.length === 0;
  const empty = none && pending.length === 0;

  return (
    <div className="sf-page sf-conn">
      <header className="sf-page__head">
        <h1>Connections</h1>
        <span className="sf-muted">
          {solo
            ? "MCP servers this machine's runs may use. The factory holds the grants; agents never see a token."
            : "MCP servers agents may use. The factory holds the grants; agents never see a token."}
        </span>
        {setup?.writable && !empty && (rows || pending.length > 0) ? (
          <Button size="sm" variant="secondary" onClick={() => setEditing(null)} data-mcp-add>
            Add MCP server
          </Button>
        ) : null}
      </header>
      {saved ? (
        <p className="sf-connection-callout" role="status" data-mcp-saved>
          {saved}
        </p>
      ) : null}
      {initial && (
        <p className="sf-connection-callout">
          A run is waiting on <strong>{initial}</strong>. Connect it below — the factory re-checks
          automatically and resumes the run.
        </p>
      )}
      {node?.role === "replica" ? <p className="sf-muted">{replicaText(node)}</p> : null}
      {!canAny && node?.role !== "replica" ? (
        <p className="sf-muted">{whyNotConnect("own")}: you can see what is connected.</p>
      ) : null}
      {none ? (
        empty ? (
          <NoServers solo={solo} setup={setup} onAdd={() => setEditing(null)} />
        ) : null
      ) : list.error && !list.data ? (
        <EmptyState title="Couldn't load the connections" text={list.error} tall />
      ) : !rows ? (
        <Skeleton height={180} />
      ) : (
        <ul className="sf-cards">
          {rows.map((row) => {
            const connected = Boolean(row.own || row.team);
            const scope = row.name === initial ? need : undefined;
            const needsAttention = !connected || (!solo && scope !== undefined && !row[scope]);
            return (
              <li
                key={row.name}
                className="sf-connection-row"
                data-server={row.name}
                data-connection-attention={needsAttention || undefined}
              >
                <Card className="sf-connection-card">
                  <CardHeader
                    title={<code>{row.name}</code>}
                    description={row.resource}
                    titleAs="h2"
                    action={<Grants row={row} solo={solo} />}
                  />
                  <CardContent>
                    {row.scopes.length > 0 ? (
                      <p className="sf-muted">Asks for: {row.scopes.join(", ")}</p>
                    ) : null}
                    {solo ? (
                      <p className="sf-muted" data-runs-use="solo">
                        {SOLO_RUNS_USE}
                      </p>
                    ) : row.grant ? (
                      <p className="sf-muted" data-runs-use={row.grant}>
                        {RUNS_USE[row.grant]}
                      </p>
                    ) : null}
                    {setup ? <ProfileAllowlists setup={setup} server={row.name} /> : null}
                    <div className="sf-mcp-actions">
                      {canAny ? (
                        <Button
                          size="sm"
                          variant={needsAttention ? "primary" : "secondary"}
                          onClick={() => setOpen(row.name)}
                        >
                          {needsAttention ? `Connect ${row.name}` : "Connect again"}
                        </Button>
                      ) : null}
                      {setup?.writable && byId.get(row.name)?.configured ? (
                        <Button
                          size="sm"
                          variant="ghost"
                          onClick={() => setEditing(byId.get(row.name))}
                          data-mcp-edit={row.name}
                        >
                          Edit server
                        </Button>
                      ) : null}
                    </div>
                    {setup ? <McpTestPanel setup={setup} server={row.name} /> : null}
                  </CardContent>
                </Card>
              </li>
            );
          })}
        </ul>
      )}
      {setup ? <Pending servers={pending} writable={setup.writable} onEdit={setEditing} /> : null}
      {editing !== undefined && setup?.writable ? (
        <Dialog
          open
          size="lg"
          onOpenChange={(o) => {
            if (!o) setEditing(undefined);
          }}
          title={editing ? `Edit ${editing.id}` : "Add MCP server"}
          description="Saved to .factory/ (factory.yaml and the task profiles). The gateway deploys it at the next factory up."
        >
          <McpServerForm
            setup={setup}
            {...(editing ? { server: editing } : {})}
            onCancel={() => setEditing(undefined)}
            onSaved={(message) => {
              setEditing(undefined);
              setSaved(message);
              loadedSetup.reload();
              list.reload();
            }}
          />
        </Dialog>
      ) : null}
      {open !== undefined && list.error !== NO_MCP && (
        <Dialog
          open
          onOpenChange={(o) => {
            if (!o) {
              setOpen(undefined);
              list.reload();
            }
          }}
          title={`Connect ${open}`}
          description={
            busy ? "Closing this ends the attempt." : "Sign in to the server to grant access."
          }
        >
          <ConnectFlowWith
            server={open}
            scope={initial === open ? need : undefined}
            connections={list.data}
            onListChanged={list.reload}
            onBusy={setBusy}
          />
        </Dialog>
      )}
    </div>
  );
}
