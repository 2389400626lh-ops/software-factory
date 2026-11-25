/**
 * A written reason the contract requires before anything is sent: a rejection, a waiver, a
 * revert (at least `MIN_REASON` characters, `reason_required`). The rule shows under the field
 * from the start, with how many characters are still missing, so nobody learns it from a refusal.
 */
import type { ChangeEvent } from "react";
import { MIN_REASON, reasonCheck } from "../../model/decisions.ts";
import { TextArea } from "../ui/text-area.tsx";

export function ReasonInput({
  label,
  hint,
  value,
  onChange,
  min = MIN_REASON,
  onSubmitShortcut,
  autoFocus = true,
}: {
  label: string;
  /** What the reason is for and where it goes; the length rule is added after it */
  hint?: string;
  value: string;
  onChange: (value: string) => void;
  min?: number;
  /** ⌘/Ctrl+Enter, only once the reason is long enough */
  onSubmitShortcut?: (value: string) => void;
  autoFocus?: boolean;
}) {
  const check = reasonCheck(value, min);
  return (
    <TextArea
      label={label}
      hint={
        <>
          {hint ? `${hint} ` : ""}
          <span
            className="sf-s"
            data-s={check.enabled ? "pass" : "waiting"}
            data-reason-ok={check.enabled}
          >
            {check.enabled ? `At least ${min} characters: done` : check.reason}
          </span>
        </>
      }
      value={value}
      onChange={(e: ChangeEvent<HTMLTextAreaElement>) => onChange(e.target.value)}
      onSubmitShortcut={(v) => {
        if (onSubmitShortcut && reasonCheck(v, min).enabled) onSubmitShortcut(v.trim());
      }}
      minRows={3}
      {...(autoFocus ? { "data-autofocus": true } : {})}
    />
  );
}
