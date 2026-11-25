/**
 * The agent's question and, for someone who may answer it, the form. The person asked may, and
 * so may the factory's owner on anyone's run (`mayAnswer`); anyone else sees the question and
 * who is asked, with no form to fill in.
 */
import { useState } from "react";
import type { Availability } from "../../model/decisions.ts";
import type { Question } from "../../model/types.ts";
import { Button } from "../ui/button.tsx";
import { TextArea } from "../ui/text-area.tsx";

export function AnswerForm({
  question,
  asked,
  availability,
  busy = false,
  onAnswer,
}: {
  question: Question;
  /** Who is asked, as the viewer reads it: "you", "Marco Rossi" */
  asked?: string;
  availability: Availability;
  busy?: boolean;
  onAnswer: (text: string) => void;
}) {
  const [text, setText] = useState("");
  const can = availability.enabled;
  return (
    <div className="sf-answer" data-can-answer={can}>
      <p className="sf-question">“{question.text}”</p>
      <p className="sf-muted">
        Asked by the {question.askedBy} stage
        {asked ? ` · ${asked === "you" ? "you are" : `${asked} is`} asked to answer` : ""}. The run
        waits until someone does.
        {can && asked && asked !== "you" ? " As the factory's owner, you may answer too." : ""}
      </p>
      {!can && (
        <p className="sf-s" data-s="waiting" role="note">
          You can't answer this: {availability.reason}
        </p>
      )}
      {can && (
        <>
          {question.options && question.options.length > 0 && (
            <fieldset className="sf-row-actions sf-options">
              <legend className="sf-sr">Suggested answers</legend>
              {question.options.map((o) => (
                <Button key={o} size="sm" variant="secondary" onClick={() => setText(o)}>
                  {o}
                </Button>
              ))}
            </fieldset>
          )}
          <TextArea
            label="Your answer"
            hint="Recorded with the run, so the question isn't asked again."
            value={text}
            onChange={(e) => setText(e.target.value)}
            onSubmitShortcut={(v) => v.trim() && onAnswer(v.trim())}
            minRows={2}
          />
          <div className="sf-row-actions">
            <Button
              variant="primary"
              disabled={busy || text.trim().length === 0}
              onClick={() => onAnswer(text.trim())}
            >
              Send answer
            </Button>
          </div>
        </>
      )}
    </div>
  );
}
