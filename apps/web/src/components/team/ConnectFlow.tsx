/**
 * The Connect flow (P2-29's broker, `TEAM_API_ROUTES.connect`): connect one MCP server for
 * yourself or, with `connections.manage`, for the team, by signing in in this browser or by
 * entering a code on any device. The factory streams the link to open (and the code), then
 * whether it worked; the person never hands a token to the page, and agents never hold one.
 *
 * Closing or cancelling aborts the request, which ends the attempt on the coordinator.
 */
import { useEffect, useRef, useState } from "react";
import type { ConnectPrompt, ConnectRequest } from "../../data/client.ts";
import { useFactory, useNode, useViewer } from "../../data/react.tsx";
import { replicaText } from "../../model/access.ts";
import { mayConnect, whyNotConnect } from "../../model/connections.ts";
import { Button } from "../ui/button.tsx";
import { SegmentedControl } from "../ui/segmented-control.tsx";
import { Spinner } from "../ui/spinner.tsx";

type State =
  | { at: "idle" }
  | { at: "asking"; flow: ConnectRequest["flow"] }
  | { at: "prompted"; flow: ConnectRequest["flow"]; prompt: ConnectPrompt }
  | { at: "connected"; scope: ConnectRequest["scope"] }
  | { at: "failed"; error: string };

export type ConnectFlowProps = {
  server: string;
  /** The scope to start on (what the run needs); the person can switch when they may do both */
  scope?: ConnectRequest["scope"];
  onConnected?: (scope: ConnectRequest["scope"]) => void;
  /** Tells the parent whether an attempt is running (to keep its own buttons honest) */
  onBusy?: (busy: boolean) => void;
};

export function ConnectFlow({ server, scope: initial, onConnected, onBusy }: ConnectFlowProps) {
  const { client } = useFactory();
  const viewer = useViewer();
  const node = useNode();
  const canOwn = mayConnect(viewer, node, "own");
  const canTeam = mayConnect(viewer, node, "team");
  const [scope, setScope] = useState<ConnectRequest["scope"]>(
    initial === "team" && canTeam ? "team" : canOwn ? "own" : "team",
  );
  const [state, setState] = useState<State>({ at: "idle" });
  const abort = useRef<AbortController | null>(null);
  const busy = state.at === "asking" || state.at === "prompted";

  useEffect(() => onBusy?.(busy), [busy, onBusy]);
  // Leaving the flow ends the attempt
  useEffect(() => () => abort.current?.abort(), []);

  const start = async (flow: ConnectRequest["flow"]) => {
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
    if (r.ok) {
      setState({ at: "connected", scope });
      onConnected?.(scope);
    } else setState({ at: "failed", error: r.error });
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
  const teamNeeded =
    initial === "team" && !canTeam ? (
      <p className="sf-muted" data-team-needed>
        This run needs the team's connection, which an admin makes. You can connect {server} for
        yourself, but this run won't use it.
      </p>
    ) : null;

  if (!canOwn && !canTeam)
    return (
      <p className="sf-connect sf-muted" data-connect-state="refused">
        {whyNotConnect("own")}.
      </p>
    );

  return (
    <div className="sf-connect sf-stack" data-connect-state={state.at} data-connect-server={server}>
      {state.at === "idle" && (
        <>
          {teamNeeded}
          {canOwn && canTeam ? (
            <SegmentedControl<ConnectRequest["scope"]>
              aria-label="Whose connection"
              size="sm"
              value={scope}
              onChange={setScope}
              options={[
                { value: "own", label: "For me" },
                { value: "team", label: "For the team" },
              ]}
            />
          ) : (
            <p className="sf-muted">
              {scope === "team"
                ? "This connects the server for the whole team: runs use the factory's own grant."
                : `This connects ${server} for you: your runs use your own grant. ${whyNotConnect("team")}.`}
            </p>
          )}
          <div className="sf-connect__go">
            <Button variant="primary" onClick={() => start("browser")} data-connect-start="browser">
              Sign in to {server}
            </Button>
            <Button variant="secondary" onClick={() => start("device")} data-connect-start="device">
              Use a code on another device
            </Button>
          </div>
        </>
      )}

      {state.at === "asking" && (
        <p className="sf-connect__wait">
          <Spinner size={14} /> Asking the factory to start…
        </p>
      )}

      {state.at === "prompted" && (
        <>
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
          {server} is connected {state.scope === "team" ? "for the team" : "for you"}.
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
