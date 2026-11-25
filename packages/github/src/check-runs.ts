import type { EvidenceCard } from "@agentrail/contracts";
import { count, failure, type GitHubClient, object, repoPath, string } from "./client.ts";

const note = "\n\n… (truncated; see the full evidence card).";
function limit(text: string, max = 65535) {
  if (Buffer.byteLength(text) <= max) return text;
  const buf = Buffer.alloc(max - Buffer.byteLength(note));
  const written = buf.write(text);
  return buf.toString("utf8", 0, written) + note;
}
/** One line of plain text, at most 200 characters, for a check run's title. */
function clip(s: string) {
  const line = s.replace(/[\p{Cc}\p{Cf}]+/gu, " ").trim();
  return line.length > 200 ? `${line.slice(0, 199)}…` : line;
}
function cell(s: string) {
  return s.replace(/[\r\n]+/g, " ").replace(/[\\|`*_[\]~<>#!]/g, (c) => `\\${c}`);
}
function literalTitle(title: string) {
  // A code element suppresses GFM autolinks and mentions. Only escaped text enters it.
  return title
    .replace(/[\p{Cc}\p{Cf}]+/gu, " ")
    .replace(/[\p{P}\p{S}]/gu, (c) => `&#${c.codePointAt(0)};`);
}
export function checkConclusion(card: EvidenceCard) {
  const active = card.gates.filter((g) => g.enforcement !== "shadow");
  const current = new Set(card.approving.map((artifact) => artifact.hash));
  if (active.some((gate) => !current.has(gate.artifactHash))) return "action_required";
  const mandatory = active.filter((g) => g.enforcement.endsWith("_mandatory"));
  if (mandatory.some((g) => g.result === "fail" || g.result === "error")) return "failure";
  if (
    mandatory.some((g) => g.result === "inconclusive") ||
    mandatory.some((g) => g.state !== "done" || !g.result)
  )
    return "action_required";
  if (!active.length || active.some((g) => g.enforcement === "advisory" && g.result !== "pass"))
    return "neutral";
  return "success";
}
export function renderEvidenceCard(card: EvidenceCard) {
  const conclusion = checkConclusion(card),
    // The readiness headline (P1-26) is what a reviewer reads first, so it is the title.
    title = card.readiness ? clip(card.readiness.headline) : `Factory gates — ${conclusion}`;
  const summary = limit(
    [
      ...(card.readiness ? [`**${cell(card.readiness.headline)}**`] : []),
      `Run ${cell(card.runId)} · <code>${literalTitle(card.workItem.title)}</code>`,
      `Verifier isolation: ${card.verifier?.isolation === "direct" ? "direct (local verification without isolation)" : (card.verifier?.isolation ?? "unreported")}`,
      `Evidence: \`${card.evidenceHash}\``,
      ...card.approving.map((a) => `Artifact ${cell(a.name)}: \`${a.hash}\``),
      "| Gate | Enforcement | Result | Evidence |\n| --- | --- | --- | --- |\n" +
        card.gates
          .map(
            (g) =>
              "| " +
              [g.name, g.enforcement, g.result ?? g.state, g.summary ?? ""].map(cell).join(" | ") +
              " |",
          )
          .join("\n"),
      ...(card.claims.length
        ? [
            "**Agent claims (unverified)**\n" +
              card.claims.map((c) => `- ${cell(c.text)}`).join("\n"),
          ]
        : []),
    ].join("\n\n"),
  );
  const annotations = card.gates.flatMap((g) =>
    (g.findings ?? []).flatMap((f) =>
      f.path && f.line && f.line >= 1
        ? [
            {
              path: f.path,
              start_line: f.line,
              end_line: f.line,
              annotation_level:
                f.severity === "high" ? "failure" : f.severity === "medium" ? "warning" : "notice",
              message: limit(f.message),
            },
          ]
        : [],
    ),
  );
  return { title, summary, annotations, conclusion };
}
const id = (value: unknown) => count(object(value).id);
export function startCheckRun(
  client: GitHubClient,
  slug: string,
  headSha: string,
  detailsUrl?: string,
  externalId?: string,
) {
  return client.request(`${repoPath(slug)}/check-runs`, id, {
    method: "POST",
    body: {
      name: "Factory gates",
      head_sha: headSha,
      status: "in_progress",
      details_url: detailsUrl,
      external_id: externalId,
    },
  });
}
export async function finishCheckRun(
  client: GitHubClient,
  slug: string,
  runId: number,
  card: EvidenceCard,
) {
  return client.retryTransient(() => publishCheckRun(client, slug, runId, card));
}
async function publishCheckRun(
  client: GitHubClient,
  slug: string,
  runId: number,
  card: EvidenceCard,
) {
  const { annotations, title, summary, conclusion } = renderEvidenceCard(card);
  // GitHub appends annotations. Recover the server-side offset after a lost PATCH response.
  const path = `${repoPath(slug)}/check-runs/${runId}`;
  const existing = await client.request(path, (value) => {
    const check = object(value);
    return {
      name: string(check.name),
      head: string(check.head_sha),
      offset: count(object(check.output).annotations_count),
    };
  });
  if (!existing.ok) return existing;
  const { name, head, offset: startOffset } = existing.value;
  if (
    name !== "Factory gates" ||
    card.approving.some((a) => a.type === "git/pull_request" && a.git && a.git.commit !== head)
  )
    return failure("Evidence card does not match this check run");
  if (startOffset > annotations.length)
    return failure("Annotation count exceeds the evidence card");
  for (let i = startOffset; ; i += 50) {
    const last = i + 50 >= annotations.length;
    const r = await client.request(path, id, {
      method: "PATCH",
      body: {
        ...(last ? { status: "completed", conclusion } : {}),
        output: { title, summary, annotations: annotations.slice(i, i + 50) },
      },
    });
    if (!r.ok) return r;
    if (last) return r;
  }
}
