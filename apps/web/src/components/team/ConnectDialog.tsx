/**
 * The Inbox's dialog for a run blocked `needs_connection` (P2-24), on its own so it can be
 * rendered under test: the Connect flow where the factory serves the connection routes (team mode,
 * P2-33; solo mode over the API, P2-F66), else `factory connect`.
 */
import { type ReactNode, useState } from "react";
import { NO_MCP } from "../../data/client.ts";
import { useConnections, useFactory, useViewer } from "../../data/react.tsx";
import { neededScope } from "../../model/connections.ts";
import { CONNECTION_RECHECK_S, connectionHelp } from "../../model/phase.ts";
import type { InboxItem } from "../../model/types.ts";
import { Button } from "../ui/button.tsx";
import { Dialog } from "../ui/dialog.tsx";
import { ConnectFlowWith } from "./ConnectFlow.tsx";

/**
 * A run blocked `needs_connection` (P2-24): which server, how to connect it, and that the engine
 * checks again every minute and as soon as a connection changes. "Check again" sends `retry`,
 * which checks now. Where the factory serves the connection routes, the dialog starts the Connect
 * flow for the named server: in team mode (P2-33), and in solo mode over the API as the
 * Connections screen does (P2-F57, P2-F66), on the one grant this machine's runs use. A block
 * that names no server, the solo fixture demo, and a factory with no MCP configured keep
 * `factory connect`.
 */
export function ConnectDialog({
  item,
  onClose,
  onCheck,
  live,
}: {
  item: InboxItem;
  onClose: () => void;
  onCheck: () => void;
  /** Stands in for the connections list in tests, as on the Connections screen */
  live?: ConnectionsLive;
}) {
  const help = connectionHelp(item);
  const viewer = useViewer();
  const { client } = useFactory();
  const flow = viewer.mode === "team" || client.source !== "fixtures";
  if (flow && help?.server)
    return (
      <ConnectFlowDialog
        item={item}
        server={help.server}
        command={help.command}
        onClose={onClose}
        onCheck={onCheck}
        {...(live ? { live } : {})}
      />
    );
  return (
    <CommandDialog item={item} onClose={onClose} onCheck={onCheck}>
      <CommandBody item={item} />
    </CommandDialog>
  );
}

type ConnectionsLive = Pick<ReturnType<typeof useConnections>, "data" | "error" | "reload">;

/** `factory connect <server>` on the factory's machine, and that the factory checks again. */
function CommandBody({ item }: { item: InboxItem }) {
  const help = connectionHelp(item);
  return (
    <div className="sf-stack" data-needs-connection={help?.server ?? ""}>
      <p>On the factory's machine, run:</p>
      <pre className="sf-mono">{help?.command}</pre>
      <p className="sf-muted">{help?.text}</p>
    </div>
  );
}

function CommandDialog({
  item,
  onClose,
  onCheck,
  children,
}: {
  item: InboxItem;
  onClose: () => void;
  onCheck: () => void;
  children: ReactNode;
}) {
  const help = connectionHelp(item);
  return (
    <Dialog
      open
      onOpenChange={(o) => !o && onClose()}
      title={help?.server ? `Connect ${help.server}` : "Connect the server this run needs"}
      description={`${item.title}: ${item.blocked?.detail ?? ""}`}
      footer={
        <>
          <Button variant="secondary" onClick={onClose}>
            Close
          </Button>
          <Button variant="primary" onClick={onCheck} data-check-connections>
            Check again
          </Button>
        </>
      }
    >
      {children}
    </Dialog>
  );
}

/** The Connect flow for the block's server, over the factory's connections list. */
function ConnectFlowDialog({
  item,
  server,
  command,
  onClose,
  onCheck,
  live,
}: {
  item: InboxItem;
  server: string;
  command: string;
  onClose: () => void;
  onCheck: () => void;
  live?: ConnectionsLive;
}) {
  const loaded = useConnections();
  const list = live ?? loaded;
  const [busy, setBusy] = useState(false);
  // Whose grant the run needs, as the block says (Wave 3b), never read from its sentence
  const need = neededScope(item.blocked);
  // No MCP configured (404): there is no flow to start, only the command and how to add one
  if (list.error === NO_MCP && !list.data)
    return (
      <CommandDialog item={item} onClose={onClose} onCheck={onCheck}>
        <CommandBody item={item} />
        <p className="sf-muted" data-no-mcp>
          This factory has no MCP servers configured. Add {server} under{" "}
          <code>integrations.mcp</code> in <code>factory.yaml</code> first.
        </p>
      </CommandDialog>
    );
  return (
    <Dialog
      open
      onOpenChange={(o) => !o && onClose()}
      title={`Connect ${server}`}
      description={`${item.title}: ${item.blocked?.detail ?? ""}`}
      footer={
        <>
          <Button variant="secondary" onClick={onClose}>
            Close
          </Button>
          <Button variant="primary" onClick={onCheck} disabled={busy} data-check-connections>
            Check again
          </Button>
        </>
      }
    >
      <div className="sf-stack" data-needs-connection={server}>
        <ConnectFlowWith
          server={server}
          {...(need ? { scope: need } : {})}
          connections={list.data}
          onListChanged={list.reload}
          onBusy={setBusy}
        />
        <p className="sf-muted">
          The factory checks again every {CONNECTION_RECHECK_S} seconds, and as soon as a connection
          changes; "Check again" checks now. Or, on the factory's machine, run{" "}
          <code>{command}</code>.
        </p>
      </div>
    </Dialog>
  );
}
