/**
 * Connections (team mode): the MCP servers this factory can connect, whether you and the team
 * hold a grant for each, and the Connect flow. Solo mode keeps Phase 1's screen exactly as it was
 * (the fixture placeholder, or "not available yet" over the API).
 */
import { useState } from "react";
import { ConnectFlow } from "@/components/team/ConnectFlow";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader } from "@/components/ui/card";
import { Dialog } from "@/components/ui/dialog";
import { EmptyState } from "@/components/ui/empty-state";
import { Skeleton } from "@/components/ui/skeleton";
import { useConnections, useNode, useViewer } from "@/data/react";
import { replicaText } from "@/model/access";
import { mayConnect, type ServerRow, serverRows, whyNotConnect } from "@/model/connections";
import { gated } from "./Gated.tsx";
import { ConnectionsScreen as SoloConnectionsScreen } from "./SettingsScreens.tsx";

const SoloConnections = gated(SoloConnectionsScreen, "catalog", "Connections");

/** `/connections`: the team's screen in team mode, Phase 1's otherwise. */
export function ConnectionsRoute({ connect }: { connect?: string | undefined }) {
  const viewer = useViewer();
  if (viewer.mode !== "team") return <SoloConnections />;
  return <TeamConnectionsScreen {...(connect ? { initial: connect } : {})} />;
}

const when = (at: string | undefined) => {
  if (!at) return "";
  const t = Date.parse(at);
  return Number.isFinite(t) ? ` · since ${new Date(t).toLocaleDateString()}` : "";
};

function Grants({ row }: { row: ServerRow }) {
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

export function TeamConnectionsScreen({ initial }: { initial?: string }) {
  const viewer = useViewer();
  const node = useNode();
  const list = useConnections();
  const [open, setOpen] = useState<string | undefined>(initial);
  const [busy, setBusy] = useState(false);
  const canAny = mayConnect(viewer, node, "own") || mayConnect(viewer, node, "team");
  const rows = list.data ? serverRows(list.data) : undefined;

  return (
    <div className="sf-page sf-conn">
      <header className="sf-page__head">
        <h1>Connections</h1>
        <span className="sf-muted">
          MCP servers agents may use. The factory holds the grants; agents never see a token.
        </span>
      </header>
      {node?.role === "replica" ? <p className="sf-muted">{replicaText(node)}</p> : null}
      {!canAny && node?.role !== "replica" ? (
        <p className="sf-muted">{whyNotConnect("own")}: you can see what is connected.</p>
      ) : null}
      {list.error && !list.data ? (
        <EmptyState title="Couldn't load the connections" text={list.error} tall />
      ) : !rows ? (
        <Skeleton height={180} />
      ) : rows.length === 0 ? (
        <EmptyState
          title="No servers to connect"
          text="This factory has no MCP servers configured. Its operator adds them to the factory's configuration."
          tall
        />
      ) : (
        <ul className="sf-cards">
          {rows.map((row) => (
            <li key={row.name} data-server={row.name}>
              <Card>
                <CardHeader
                  title={<code>{row.name}</code>}
                  description={row.resource}
                  titleAs="h2"
                  action={<Grants row={row} />}
                />
                <CardContent>
                  {row.scopes.length > 0 ? (
                    <p className="sf-muted">Asks for: {row.scopes.join(", ")}</p>
                  ) : null}
                  {canAny ? (
                    <Button
                      size="sm"
                      variant={row.own || row.team ? "secondary" : "primary"}
                      onClick={() => setOpen(row.name)}
                    >
                      {row.own || row.team ? "Connect again" : `Connect ${row.name}`}
                    </Button>
                  ) : null}
                </CardContent>
              </Card>
            </li>
          ))}
        </ul>
      )}
      {open !== undefined && (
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
          <ConnectFlow server={open} onConnected={() => list.reload()} onBusy={setBusy} />
        </Dialog>
      )}
    </div>
  );
}
