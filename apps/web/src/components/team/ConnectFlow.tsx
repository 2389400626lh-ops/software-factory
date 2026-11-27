/**
 * The Connect flow (P2-29's broker, `TEAM_API_ROUTES.connect`): connect one MCP server for
 * yourself or, with `connections.manage`, for the team, by signing in in this browser or by
 * entering a code on any device. The factory streams the link to open (and the code), then
 * whether it worked; the person never hands a token to the page, and agents never hold one.
 *
 * Wave 3b (P2-R3c H1, H2, M2):
 * - Signing in in this browser is offered only where the factory lists the `browser` flow: its
 *   callback listens on the coordinator's own loopback, so it works only on the factory's
 *   machine. Elsewhere the device code is the way, and a refused browser sign-in (403) falls back
 *   to it, saying why.
 * - Whose grant a run needs comes from the block's structured scope (`need`), and whose grant
 *   runs use on the server from `servers[].grant`. The copy says plainly when a connection won't
 *   unblock the run. With no run to go by and both scopes possible, the person picks.
 *
 * Solo mode (P2-F57): the owner on loopback connects with `team`, the one grant this machine's
 * runs use, so there is no choice to make, and the copy says this machine's runs use it.
 *
 * Closing or cancelling aborts the request, which ends the attempt on the coordinator.
 */
import type { ConnectionsResponse } from "@agentrail/contracts";
import { useEffect, useRef, useState } from "react";
import { BROWSER_FLOW_REFUSED, type ConnectPrompt } from "../../data/client.ts";
import { useConnections, useFactory, useNode, useViewer } from "../../data/react.tsx";
import { replicaText } from "../../model/access.ts";
import {
  afterAttempt,
  type ConnectContext,
  connectedText,
  connectFlows,
  connectNote,
  type Flow,
  mayConnect,
  type Scope,
  serverGrant,
  whyNotConnect,
} from "../../model/connections.ts";
import { Button } from "../ui/button.tsx";
import { SegmentedControl } from "../ui/segmented-control.tsx";
import { Spinner } from "../ui/spinner.tsx";

type State =
  | { at: "idle" }
  | { at: "asking"; flow: Flow }
  | { at: "prompted"; flow: Flow; prompt: ConnectPrompt }
  | { at: "connected"; scope: Scope }
  | { at: "failed"; error: string };

export type ConnectFlowProps = {
  server: string;
  /**
   * Whose grant the run needs (`blocked.connectionScope`), when the flow opens for a blocked run.
   * Absent: no run to go by, and a person who may connect both picks one.
   */
  scope?: Scope | undefined;
  /** The run's requester, when known: a run that needs an own grant needs theirs */
  requesterId?: string | undefined;
  onConnected?: (scope: Scope) => void;
  /** Tells the parent whether an attempt is running (to keep its own buttons honest) */
  onBusy?: (busy: boolean) => void;
};

/** The scope to start on: the run's need where the viewer may give it, else the only one they may. */
export function startScope(
  need: Scope | undefined,
  canOwn: boolean,
  canTeam: boolean,
): Scope | undefined {
  if (canOwn && canTeam) return need;
  if (need === "team" && canTeam) return "team";
  return canOwn ? "own" : canTeam ? "team" : undefined;
}

/** The flow, loading the connections list itself (flows, and whose grant runs use). */
export function ConnectFlow(props: ConnectFlowProps) {
  const list = useConnections();
  return <ConnectFlowWith {...props} connections={list.data} onListChanged={list.reload} />;
}

/**
 * The flow over a connections list the caller holds (`undefined` while it loads: only the device
 * flow is offered until it says the browser one works here).
 */
export function ConnectFlowWith({
  server,
  scope: need,
  requesterId,
  onConnected,
  onBusy,
  connections,
  onListChanged,
}: ConnectFlowProps & {
  connections: ConnectionsResponse | undefined;
  onListChanged?: () => void;
}) {
  const { client } = useFactory();
  const viewer = useViewer();
  const node = useNode();
  const canOwn = mayConnect(viewer, node, "own");
  const canTeam = mayConnect(viewer, node, "team");
  const [picked, setScope] = useState<Scope | undefined>(() => startScope(need, canOwn, canTeam));
  // Roles can arrive after the first render: someone who may give only one scope never has to pick
  const scope = canOwn && canTeam ? picked : (picked ?? startScope(need, canOwn, canTeam));
  const [state, setState] = useState<State>({ at: "idle" });
  /** The factory refused the browser sign-in here: only the device flow from now on */
  const [browserRefused, setBrowserRefused] = useState(false);
  const abort = useRef<AbortController | null>(null);
  const busy = state.at === "asking" || state.at === "prompted";

  useEffect(() => onBusy?.(busy), [busy, onBusy]);
  // Leaving the flow ends the attempt
  useEffect(() => () => abort.current?.abort(), []);

  const flows = connectFlows(connections).filter((f) => !(f === "browser" && browserRefused));
  const context = (s: Scope): ConnectContext => ({
    server,
    scope: s,
    need,
    grant: serverGrant(connections, server),
    isRequester: requesterId === undefined ? undefined : requesterId === viewer.id,
    solo: viewer.mode === "solo",
  });

  const start = async (flow: Flow) => {
    if (!scope) return;
    abort.current?.abort();
    const controller = new AbortController();
    abort.current = controller;
    setState({ at: "asking", flow });
    const r = await client.connect(
      { server, scope, flow },
      (prompt) => {
        if (!controller.signal.aborted) setState({ at: "prompted", flow, prompt });
      },
      controller.signal,
    );
    if (controller.signal.aborted) return;
    abort.current = null;
    const next = afterAttempt(flow, r);
    if (next.at === "connected") {
      setState({ at: "connected", scope });
      onListChanged?.();
      onConnected?.(scope);
    } else if (next.at === "fallback") {
      // Not on the factory's machine: the code works from anywhere
      setBrowserRefused(true);
      void start(next.flow);
    } else setState({ at: "failed", error: next.error });
  };
  const cancel = () => {
    abort.current?.abort();
    abort.current = null;
    setState({ at: "idle" });
  };

  if (node?.role === "replica")
    return (
      <p className="sf-connect" data-connect-state="replica">
        {replicaText(node)}
      </p>
    );
  if (!canOwn && !canTeam)
    return (
      <p className="sf-connect sf-muted" data-connect-state="refused">
        {whyNotConnect("own")}.
      </p>
    );

  const teamNeeded =
    need === "team" && !canTeam ? (
      <p className="sf-muted" data-team-needed>
        This run needs the team's connection, which an admin makes. You can connect {server} for
        yourself, but this run won't use it.
      </p>
    ) : null;
  const browserNote = browserRefused ? (
    <p className="sf-muted" data-browser-refused>
      {BROWSER_FLOW_REFUSED}
    </p>
  ) : connections && !flows.includes("browser") ? (
    <p className="sf-muted" data-browser-elsewhere>
      Signing in in this browser works only on the factory's own machine. From here, use a code:
      open the link on any device and enter the code.
    </p>
  ) : null;

  return (
    <div
      className="sf-connect sf-stack"
      data-connect-state={state.at}
      data-connect-server={server}
      data-connect-scope={scope ?? "unchosen"}
      data-connect-flows={flows.join(" ")}
    >
      {state.at === "idle" && (
        <>
          {teamNeeded}
          {canOwn && canTeam && scope === undefined ? (
            <div className="sf-stack" data-scope-choice>
              <p>
                Whose connection is this? A run uses either the team's grant or its requester's own,
                as the factory sets per server.
              </p>
              <div className="sf-connect__go">
                <Button variant="secondary" onClick={() => setScope("own")} data-choose-scope="own">
                  For me
                </Button>
                <Button
                  variant="secondary"
                  onClick={() => setScope("team")}
                  data-choose-scope="team"
                >
                  For the team
                </Button>
              </div>
            </div>
          ) : null}
          {canOwn && canTeam && scope !== undefined ? (
            <SegmentedControl<Scope>
              aria-label="Whose connection"
              size="sm"
              value={scope}
              onChange={setScope}
              options={[
                { value: "own", label: "For me" },
                { value: "team", label: "For the team" },
              ]}
            />
          ) : null}
          {scope !== undefined && !teamNeeded ? (
            <p className="sf-muted" data-connect-note>
              {connectNote(context(scope))}
              {canOwn && !canTeam && scope === "own" ? ` ${whyNotConnect("team")}.` : ""}
            </p>
          ) : null}
          {browserNote}
          {scope !== undefined ? (
            <div className="sf-connect__go">
              {flows.includes("browser") ? (
                <Button
                  variant="primary"
                  onClick={() => start("browser")}
                  data-connect-start="browser"
                >
                  Sign in to {server} in this browser
                </Button>
              ) : null}
              {flows.includes("device") ? (
                <Button
                  variant={flows.includes("browser") ? "secondary" : "primary"}
                  onClick={() => start("device")}
                  data-connect-start="device"
                >
                  Use a code on another device
                </Button>
              ) : null}
            </div>
          ) : null}
        </>
      )}

      {state.at === "asking" && (
        <>
          {browserNote}
          <p className="sf-connect__wait">
            <Spinner size={14} /> Asking the factory to start…
          </p>
        </>
      )}

      {state.at === "prompted" && (
        <>
          {browserNote}
          {state.prompt.userCode !== undefined ? (
            <div className="sf-stack">
              <p>
                On any device, open{" "}
                <a
                  href={state.prompt.url}
                  target="_blank"
                  rel="noopener noreferrer"
                  data-connect-link
                >
                  {state.prompt.url}
                </a>{" "}
                and enter this code:
              </p>
              <p className="sf-connect__code sf-mono" data-user-code={state.prompt.userCode}>
                {state.prompt.userCode}
              </p>
            </div>
          ) : (
            <p>
              <a
                className="sf-connect__open"
                href={state.prompt.url}
                target="_blank"
                rel="noopener noreferrer"
                data-connect-link
              >
                Open the sign-in page for {server}
              </a>{" "}
              in a new tab and allow access. This page waits for it.
            </p>
          )}
          <p className="sf-connect__wait sf-muted">
            <Spinner size={14} /> Waiting for you to finish signing in…
          </p>
          <div>
            <Button variant="ghost" size="sm" onClick={cancel}>
              Cancel
            </Button>
          </div>
        </>
      )}

      {state.at === "connected" && (
        <p className="sf-connect__done" role="status">
          {connectedText(context(state.scope))}
        </p>
      )}

      {state.at === "failed" && (
        <>
          <p className="sf-connect__error" role="alert">
            Not connected: {state.error}
          </p>
          <div>
            <Button variant="secondary" size="sm" onClick={() => setState({ at: "idle" })}>
              Try again
            </Button>
          </div>
        </>
      )}
    </div>
  );
}
