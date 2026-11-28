/**
 * A run's previews (ADR-0020 §1–§4): the app its agent is building, served from the worker while
 * the attempt's lease lives. Each opens in a new tab, never in a frame (the preview gate sends
 * `frame-ancestors 'none'`), and without an opener or a referrer: the preview is the sandbox's
 * page, not the factory's.
 */
import type { PreviewView } from "@agentrail/contracts";
import { relative } from "../../lib/format.ts";
import { safePreviewUrl } from "../../model/session.ts";
import { Section } from "../bits.tsx";

const stageName = (s: PreviewView["stage"]) =>
  `${s.id}${s.branch ? ` · branch ${s.branch}` : ""}${s.attempt > 1 ? ` · attempt ${s.attempt}` : ""}`;

export function Previews({
  previews,
  running,
  now,
  error,
}: {
  previews: readonly PreviewView[];
  /** An agent attempt runs now (a preview lives only as long as its lease) */
  running: boolean;
  now: number;
  error?: string | undefined;
}) {
  const open = previews
    .map((p) => ({ p, href: safePreviewUrl(p.url) }))
    .filter((x): x is { p: PreviewView; href: string } => x.href !== undefined);
  return (
    <Section title="Preview">
      {open.length > 0 ? (
        <ul className="sf-plain sf-previews" data-previews>
          {open.map(({ p, href }) => (
            <li key={p.previewId} data-preview={p.previewId}>
              <a href={href} target="_blank" rel="noopener noreferrer" data-preview-link>
                Open the preview
              </a>{" "}
              <span className="sf-muted">
                of {stageName(p.stage)} · port {p.port} · opened{" "}
                <time dateTime={p.openedAt}>{relative(Date.parse(p.openedAt), now)}</time>
              </span>
              <br />
              <code className="sf-muted">{href}</code>
            </li>
          ))}
        </ul>
      ) : (
        <p className="sf-muted" data-no-preview>
          {error
            ? `Couldn't read the previews: ${error}`
            : running
              ? "No preview is open. A run gets one when its runner declares a preview port and its sandbox can expose it."
              : "No preview: a preview lives only while an agent attempt runs."}
        </p>
      )}
      {open.length > 0 && (
        <p className="sf-muted">
          It opens in a new tab, for people who may read this run, and closes when the attempt ends.
          What you do in it changes the sandbox, not the change: only what the agent pushes is
          checked and approved.
        </p>
      )}
    </Section>
  );
}
