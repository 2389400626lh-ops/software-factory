/**
 * A plan, rendered from its Markdown one source line per row, so a comment anchors to the line
 * the agent wrote. Lines that changed since the previous version are marked; comments show under
 * their line. No HTML is built from the plan's text: every piece is a React element.
 */
import type { PlanComment } from "@agentrail/contracts";
import { type ReactNode, useState } from "react";
import { commentsByLine, lineComment } from "../../model/decisions.ts";
import type { Inline, MdLine } from "../../model/markdown.ts";
import { Button } from "../ui/button.tsx";
import { TextArea } from "../ui/text-area.tsx";

function inline(parts: readonly Inline[]): ReactNode[] {
  return parts.map((p, i) => {
    const key = i;
    switch (p.t) {
      case "code":
        return <code key={key}>{p.text}</code>;
      case "strong":
        return <strong key={key}>{p.text}</strong>;
      case "em":
        return <em key={key}>{p.text}</em>;
      case "link":
        return (
          <a key={key} href={p.href} target="_blank" rel="noreferrer">
            {p.text}
          </a>
        );
      default:
        return <span key={key}>{p.text}</span>;
    }
  });
}

function content(l: MdLine): ReactNode {
  switch (l.kind) {
    case "heading": {
      const level = Math.min(6, Math.max(1, l.level ?? 2));
      // The screen has its own h1 and h2: a plan's "# Title" starts at h3
      const Tag = `h${Math.min(6, level + 2)}` as "h3";
      return <Tag data-level={level}>{inline(l.inline)}</Tag>;
    }
    case "item":
      return (
        <p className="sf-plan__item" style={{ paddingInlineStart: `${(l.depth ?? 0) * 1.25}rem` }}>
          <span className="sf-plan__marker">{/^\d/.test(l.marker ?? "") ? l.marker : "•"}</span>
          <span>{inline(l.inline)}</span>
        </p>
      );
    case "code":
      return <pre className="sf-plan__code">{l.source || " "}</pre>;
    case "fence":
      return <span className="sf-sr">code block</span>;
    case "quote":
      return <blockquote>{inline(l.inline)}</blockquote>;
    case "rule":
      return <hr />;
    case "blank":
      return null;
    default:
      return <p>{inline(l.inline)}</p>;
  }
}

export type PlanDocumentProps = {
  lines: readonly MdLine[];
  comments: readonly PlanComment[];
  /** Line numbers that are new or changed since the previous version */
  changed?: ReadonlySet<number>;
  /** Whether the viewer may add comments (they go with "Request changes") */
  editable: boolean;
  onPut?: (comment: PlanComment) => void;
  onRemove?: (line: number) => void;
  /** A line whose comment box starts open (tests) */
  initialDraft?: number;
};

export function PlanDocument({
  lines,
  comments,
  changed,
  editable,
  onPut,
  onRemove,
  initialDraft,
}: PlanDocumentProps) {
  const [draftLine, setDraftLine] = useState<number | null>(initialDraft ?? null);
  const [text, setText] = useState("");
  const byLine = commentsByLine(comments);
  const start = (l: MdLine) => {
    setDraftLine(l.line);
    setText(byLine.get(l.line)?.[0]?.text ?? "");
  };
  const save = (l: MdLine) => {
    onPut?.(lineComment(l.line, l.source, text));
    setDraftLine(null);
    setText("");
  };
  return (
    <ol className="sf-plan" data-editable={editable}>
      {lines.map((l) => {
        const mine = byLine.get(l.line) ?? [];
        const commentable =
          editable && l.kind !== "blank" && l.kind !== "fence" && l.kind !== "rule";
        return (
          <li
            key={l.line}
            className="sf-plan__line"
            data-kind={l.kind}
            data-line={l.line}
            data-changed={changed?.has(l.line) || undefined}
            data-commented={mine.length > 0 || undefined}
          >
            <span className="sf-plan__no sf-mono" aria-hidden="true">
              {l.line}
            </span>
            <div className="sf-plan__body">
              {content(l)}
              {changed?.has(l.line) && <span className="sf-sr"> (changed in this version)</span>}
              {mine.map((c) => (
                <div
                  key={`${c.line}:${c.text}`}
                  className="sf-plan__comment"
                  data-comment-line={c.line}
                >
                  <p>{c.text}</p>
                  {editable && (
                    <span className="sf-row-actions">
                      <Button size="sm" variant="ghost" onClick={() => start(l)}>
                        Edit
                      </Button>
                      <Button size="sm" variant="ghost" onClick={() => onRemove?.(l.line)}>
                        Remove
                      </Button>
                    </span>
                  )}
                </div>
              ))}
              {draftLine === l.line && editable && (
                <div className="sf-plan__draft">
                  <TextArea
                    label={`Comment on line ${l.line}`}
                    value={text}
                    onChange={(e) => setText(e.target.value)}
                    onSubmitShortcut={() => save(l)}
                    minRows={2}
                    data-autofocus
                  />
                  <span className="sf-row-actions">
                    <Button
                      size="sm"
                      variant="primary"
                      disabled={text.trim() === ""}
                      onClick={() => save(l)}
                    >
                      Save comment
                    </Button>
                    <Button size="sm" variant="ghost" onClick={() => setDraftLine(null)}>
                      Cancel
                    </Button>
                  </span>
                </div>
              )}
            </div>
            {commentable && mine.length === 0 && draftLine !== l.line && (
              <button
                type="button"
                className="sf-plan__add"
                aria-label={`Comment on line ${l.line}`}
                onClick={() => start(l)}
              >
                +
              </button>
            )}
          </li>
        );
      })}
    </ol>
  );
}
