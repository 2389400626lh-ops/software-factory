import type { RunDetailResponse } from "@agentrail/contracts";
import { type Change, gates } from "./executor.ts";
import { fail, field, type ModelKey, runnerStatus, type Workspace } from "./model.ts";
import { runnerEligible } from "./runners.ts";
import type { HostedDirectory } from "./scim.ts";

export { failureDetail, type RunnerFailureCode } from "./runner-failures.ts";

export const localKeyId = "local-runner-subscription";
export function modelFor(
  w: Workspace,
  directory?: HostedDirectory,
): Pick<ModelKey, "provider" | "label" | "authKind" | "id"> | undefined {
  if (w.keys[0]) return w.keys[0];
  const r = w.runners?.find(
    (r) =>
      runnerEligible(r, directory) &&
      runnerStatus(r) === "online" &&
      (r.capabilities.claude || r.capabilities.codex),
  );
  if (r)
    return {
      id: localKeyId,
      provider: r.capabilities.claude ? "anthropic" : "openai",
      label: "Local runner",
      authKind: "subscription",
    };
}
export function feedbackFor(r: RunDetailResponse) {
  const last = r.approvals?.at(-1)?.decisions.at(-1);
  return [
    last?.comment,
    ...(last?.comments ?? []).map((c) => c.text),
    ...r.events.flatMap((e) => (e.type === "session.guidance_sent" ? [e.payload.message] : [])),
  ]
    .filter(Boolean)
    .join("\n");
}
export function reportedChange(input: Record<string, unknown>): Change {
  const bounded = (key: string, max: number) => {
    const text = field(input, key, max);
    if (Buffer.byteLength(text) > max) fail(400, `Invalid ${key}`);
    return text;
  };
  const diff = bounded("diff", 2 * 1024 * 1024),
    summary = bounded("summary", 65536);
  const notes = input.evidence ?? {};
  if (typeof notes !== "object" || Array.isArray(notes)) fail(400, "Invalid evidence");
  const evidence = {} as Change["evidence"];
  for (const gate of gates) {
    const record = notes as Record<string, unknown>;
    evidence[gate] =
      record[gate] === undefined ? "No additional runner note." : field(record, gate, 65536);
  }
  return { diff, summary, evidence };
}
