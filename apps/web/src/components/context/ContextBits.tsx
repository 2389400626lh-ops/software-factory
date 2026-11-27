/**
 * Small pieces of the context screens: a record's kind, who wrote it (an agent marked as one),
 * where it applies, and its Markdown body. A body an agent wrote is untrusted text: it is shown
 * as React elements, never as HTML, and only http(s) and mailto links become links.
 */
import type { ContextRecordKind, ContextScope, ContextWriteInfo } from "@agentrail/contracts";
import { Link } from "@tanstack/react-router";
import type { ReactNode } from "react";
import { KIND_LABEL, scopeLabel, writerName, writtenByAgent } from "../../model/context.ts";
import { type Inline, parseMarkdown } from "../../model/markdown.ts";
import { Badge, type BadgeTone } from "../ui/badge.tsx";

const KIND_TONE: Record<ContextRecordKind, BadgeTone> = {
  decision: "purple",
  spec: "info",
  convention: "info",
  runbook: "neutral",
  note: "neutral",
  run_summary: "neutral",
};

export function KindBadge({ kind }: { kind: ContextRecordKind }) {
  return (
    <Badge tone={KIND_TONE[kind]} data-kind={kind}>
      {KIND_LABEL[kind]}
    </Badge>
  );
}

/** "Written by an agent" in a run: never shown as a person's word. */
export function AgentBadge({ info }: { info: Pick<ContextWriteInfo, "by" | "runId"> }) {
  if (!writtenByAgent(info)) return null;
  return (
    <Badge tone="warning" data-agent-written>
      written by an agent
    </Badge>
  );
}

const when = (at: string) => {
  const t = Date.parse(at);
  return Number.isFinite(t) ? new Date(t).toLocaleString() : at;
};

/** "Avery Lin, 3 Nov 2026" / "an agent (implement) in run r_a04, …". */
export function WriteLine({
  info,
  verb,
  names,
}: {
  info: ContextWriteInfo;
  verb: string;
  names: ReadonlyMap<string, string>;
}) {
  return (
    <span className="sf-ctx__write" data-by={info.by}>
      {verb} by {writerName(info.by, names)}
      {info.runId ? (
        <>
          {" "}
          in run{" "}
          <Link to="/runs/$runId" params={{ runId: info.runId }}>
            {info.runId}
          </Link>
        </>
      ) : null}
      , {when(info.at)}
    </span>
  );
}

export function ScopeLine({ scope }: { scope: ContextScope }) {
  return (
    <span className="sf-ctx__scope" data-level={scope.level}>
      {scopeLabel(scope)}
    </span>
  );
}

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
          <a key={key} href={p.href} target="_blank" rel="noopener noreferrer">
            {p.text}
          </a>
        );
      default:
        return <span key={key}>{p.text}</span>;
    }
  });
}

/** A record's Markdown body, line by line (`model/markdown.ts`). */
export function RecordBody({ text }: { text: string }) {
  const lines = parseMarkdown(text);
  return (
    <div className="sf-ctx__body">
      {lines.map((l) => {
        const key = l.line;
        switch (l.kind) {
          case "heading":
            return <h3 key={key}>{inline(l.inline)}</h3>;
          case "item":
            return (
              <p
                key={key}
                className="sf-ctx__item"
                style={{ paddingInlineStart: `${(l.depth ?? 0) * 1.25}rem` }}
              >
                <span className="sf-ctx__marker">
                  {/^\d/.test(l.marker ?? "") ? l.marker : "•"}
                </span>{" "}
                {inline(l.inline)}
              </p>
            );
          case "code":
            return (
              <pre key={key} className="sf-ctx__code">
                {l.source || " "}
              </pre>
            );
          case "fence":
          case "blank":
            return null;
          case "quote":
            return <blockquote key={key}>{inline(l.inline)}</blockquote>;
          case "rule":
            return <hr key={key} />;
          default:
            return (
              <p key={key} className="sf-ctx__p">
                {inline(l.inline)}
              </p>
            );
        }
      })}
    </div>
  );
}
