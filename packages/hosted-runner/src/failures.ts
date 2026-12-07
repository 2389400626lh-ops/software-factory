import type { Telemetry } from "./types.ts";

export const runnerFailureMessages = {
  agent_missing: "Local runner requires Claude CLI or Codex CLI installed and signed in.",
  repo_mismatch:
    "Local runner repository origin does not match the connected workspace repository.",
  clone_failed: "Local runner could not clone the local repository.",
  agent_failed: "Local coding CLI failed while preparing changes.",
  patch_invalid: "Local runner could not generate or apply a valid diff.",
  no_changes: "Local coding CLI finished without modifying any files.",
  protected_path:
    "Proposed changes touched a protected path (.git, .github, .env, .claude, auth, billing, migrations, infra, .factory).",
  secret_detected: "Proposed diff matched a secret pattern and was blocked before upload.",
  symlink_escape: "Proposed changes included an unsafe symlink outside the repository.",
  docker_required: "Docker is required to run isolated repository checks (or pass --skip-checks).",
  runtime_mismatch:
    "Local runner runtime (e.g. Node.js) does not satisfy the repository's minimum version requirement.",
  checks_failed: "Repository verification checks failed on the proposed changes.",
  timeout: "Local runner timed out while preparing this revision.",
} as const;

export type RunnerFailureCode = keyof typeof runnerFailureMessages;

export function failureDetail(code: unknown): string {
  return typeof code === "string" && Object.hasOwn(runnerFailureMessages, code)
    ? runnerFailureMessages[code as RunnerFailureCode]
    : "The local runner could not prepare this revision.";
}

export function redact(detail: string): string {
  return detail
    .replace(
      /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g,
      "[redacted]",
    )
    .replace(/(?:sfr_|\bsk-|github_pat_|gh[pousr]_)[\w-]+|Bearer\s+[^\s]+/gi, "[redacted]")
    .replace(/(https?:\/\/)[^/\s]+@/gi, "$1[redacted]@");
}

export function diagnostic(detail: string): string {
  return redact(detail)
    .replace(/\p{Cc}/gu, " ")
    .trim()
    .slice(-600);
}

export class RunnerPrepareError extends Error {
  transcript?: string;
  telemetry?: Telemetry;
  readonly code: RunnerFailureCode;
  constructor(code: RunnerFailureCode, detail = "") {
    super([runnerFailureMessages[code], diagnostic(detail)].filter(Boolean).join(" "));
    this.code = code;
  }
}
