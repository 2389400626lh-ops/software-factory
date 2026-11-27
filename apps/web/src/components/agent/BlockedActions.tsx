/**
 * A blocked run: why, in the server's words, and only the actions the engine accepts for that
 * reason. A gate failure offers guidance, a waiver (when a failed gate can be waived) and
 * cancel, never "Try again": the engine refuses a retry there and the button could only fail.
 */
import type { BlockedAction, BlockedActionId } from "../../model/phase.ts";
import { Button } from "../ui/button.tsx";

export function BlockedActions({
  reason,
  label,
  detail,
  actions,
  noRetry,
  busy = false,
  none = "Nothing here can clear this block from this client.",
  connect,
  onAction,
}: {
  reason: string;
  /** The reason in words: "gate failed" */
  label: string;
  /** The server's sentence */
  detail: string;
  actions: readonly BlockedAction[];
  /** Why there is no "Try again", when there isn't */
  noRetry?: string;
  busy?: boolean;
  /** Why there is no action at all (Phase 2: the viewer's role, or a read-only replica) */
  none?: string;
  /** `needs_connection` (P2-24): the command that connects the server, and what happens next */
  connect?: { command: string; text: string };
  onAction: (id: BlockedActionId) => void;
}) {
  return (
    <div className="sf-blocked" data-blocked-reason={reason}>
      <p className="sf-blocked__line">
        <span className="sf-s" data-s="blocked">
          {label}
        </span>{" "}
        {detail}
      </p>
      {connect && (
        <p className="sf-blocked__line" data-connect={connect.command}>
          Run <code>{connect.command}</code>. {connect.text}
        </p>
      )}
      {noRetry && (
        <p className="sf-blocked__line sf-muted" data-no-retry>
          {noRetry}
        </p>
      )}
      {actions.length > 0 ? (
        <>
          <div className="sf-row-actions">
            {actions.map((a, i) => (
              <Button
                key={a.id}
                variant={i === 0 ? "primary" : a.id === "cancel" ? "ghost" : "secondary"}
                disabled={busy}
                title={a.hint}
                data-action={a.id}
                onClick={() => onAction(a.id)}
              >
                {a.label}
              </Button>
            ))}
          </div>
          <ul className="sf-plain sf-muted sf-blocked__hints">
            {actions.map((a) => (
              <li key={a.id}>
                <strong>{a.label}:</strong> {a.hint}
              </li>
            ))}
          </ul>
        </>
      ) : (
        <p className="sf-muted">{none}</p>
      )}
    </div>
  );
}
