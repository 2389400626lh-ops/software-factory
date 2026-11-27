/**
 * The Inbox's "Check, then retry" dialog for an effect whose outcome is unknown (ADR-0018): what
 * happened, what retrying does, the duplicate it can't rule out, and a button that sends exactly
 * the key shown, and is disabled while there is none.
 */
import { type EffectKey, effectRetryText } from "../../model/phase.ts";
import { Button } from "../ui/button.tsx";
import { Skeleton } from "../ui/skeleton.tsx";

/** The dialog's buttons: "Check, then retry" sends the key shown, and only once there is one. */
export function RetryEffectFooter({
  effect,
  onClose,
  onSend,
}: {
  effect: EffectKey;
  onClose: () => void;
  onSend: (effect: string) => void;
}) {
  const key = effect.state === "ready" ? effect.key : undefined;
  return (
    <>
      <Button variant="secondary" onClick={onClose}>
        Cancel
      </Button>
      <Button
        variant="primary"
        disabled={key === undefined}
        data-retry-effect={key ?? ""}
        onClick={() => {
          if (key !== undefined) onSend(key);
        }}
      >
        Check, then retry
      </Button>
    </>
  );
}

/** What happened, what retrying does, and what it can't promise (ADR-0018 rules 4–5). */
export function RetryEffectBody({ effect }: { effect: EffectKey }) {
  const { does, gap } = effectRetryText(effect.state === "ready" ? effect.key : undefined);
  return (
    <div className="sf-stack" data-outcome-unknown>
      <p>
        The factory asked for this and couldn't tell whether it happened: the connection failed
        before an answer, and looking it up didn't settle it.
      </p>
      <p>Retrying {does.charAt(0).toLowerCase() + does.slice(1)}</p>
      <p data-retry-gap>{gap}</p>
      {effect.state === "loading" ? (
        <Skeleton height={18} width="60%" />
      ) : effect.state === "ready" ? (
        <p className="sf-muted">
          Effect <code className="sf-mono">{effect.key}</code>
        </p>
      ) : (
        <p className="sf-muted" data-retry-unavailable>
          {effect.why}
        </p>
      )}
    </div>
  );
}
