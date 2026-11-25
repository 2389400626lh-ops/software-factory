/**
 * `factory plan`: what a change to `.factory/` changes in the effective configuration, compared
 * with a base revision. It is what a reviewer reads before merging a configuration change, and
 * what the "Factory config" check posts on a pull request.
 *
 * - The base is read from git objects (git-config.ts); the head is the working tree, or with
 *   `--head` another revision, also read from git objects. Nothing is checked out or executed, so
 *   planning an untrusted pull request's head is safe.
 * - Both sides go through validate's loader and `extends:` resolution (effective.ts), and the
 *   head is validated in full: a configuration that doesn't validate never applies, so the plan
 *   says so and exits 1.
 * - `--check` also writes the report to the GitHub Actions job summary. `--publish` posts it as
 *   the "Factory config" check run, with one annotation per validation problem.
 */
import { appendFileSync, existsSync, realpathSync, statSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { createGitHubClient } from "@agentrail/github";
import { defaultSeams } from "./defaults.ts";
import { type EffectiveConfig, effectiveConfig } from "./effective.ts";
import { defaultBase, gitTop, readTreeAt, resolveCommit, type TreeCopy } from "./git-config.ts";
import { PLAN_EXIT, type PlanArgs } from "./plan-args.ts";
import { diffConfigs } from "./plan-diff.ts";
import { diffOtherFiles } from "./plan-files.ts";
import {
  CHECK_TITLE,
  checkTitle,
  formatPlanJson,
  formatPlanMarkdown,
  formatPlanText,
  type PlanReport,
  type PlanRevision,
} from "./plan-format.ts";
import type { Problem } from "./problems.ts";
import type { Seams } from "./seams.ts";
import { validateFactory } from "./validate.ts";
import { findFactoryDir, loadWorkspace, type Workspace } from "./workspace.ts";

export interface PlanRuntime {
  cwd: string;
  out: (text: string) => void;
  err: (text: string) => void;
  /** The process environment (GITHUB_TOKEN, GITHUB_REPOSITORY, GITHUB_STEP_SUMMARY, ...). */
  env: Readonly<Record<string, string | undefined>>;
  seams?: Seams;
  fetch?: (url: URL, init: RequestInit) => Promise<Response>;
  signal?: AbortSignal;
}

export type PlanResult =
  | { ok: true; report: PlanReport; top: string }
  | { ok: false; code: number; error: string };

const toPosix = (p: string) => (sep === "/" ? p : p.split(sep).join("/"));

/** The directory to plan and the repository it is in. */
async function locate(
  args: PlanArgs,
  cwd: string,
): Promise<{ ok: true; top: string; dir: string; rel: string } | { ok: false; error: string }> {
  const found = findFactoryDir(args.dir, cwd);
  let dir: string;
  if (found.ok) dir = realpathSync(found.root);
  else {
    // No `.factory/` in the working tree: a revision may still have one, at the top.
    const start = args.dir === undefined ? cwd : resolve(cwd, args.dir);
    if (!existsSync(start) || !statSync(start).isDirectory())
      return { ok: false, error: found.error };
    const top = await gitTop(start);
    if (top === undefined) return { ok: false, error: found.error };
    dir = join(args.dir === undefined ? top : realpathSync(start), ".factory");
  }
  const top = await gitTop(existsSync(dir) ? dir : dirname(dir));
  if (top === undefined)
    return {
      ok: false,
      error: `${dirname(dir)} is not in a git repository; \`factory plan\` compares with a git revision`,
    };
  const rel = toPosix(relative(realpathSync(top), dir));
  if (rel === "" || rel.startsWith(".."))
    return { ok: false, error: `${dir} is not inside the repository at ${top}` };
  return { ok: true, top, dir, rel };
}

function load(dir: string | undefined): { ws: Workspace; config: EffectiveConfig } | undefined {
  if (dir === undefined) return undefined;
  const ws = loadWorkspace(dir);
  return { ws, config: effectiveConfig(ws) };
}

/** Computes the plan. No output, no network. */
export async function computePlan(
  args: PlanArgs,
  rt: Pick<PlanRuntime, "cwd" | "seams">,
): Promise<PlanResult> {
  const where = await locate(args, rt.cwd);
  if (!where.ok) return { ok: false, code: PLAN_EXIT.error, error: where.error };
  const { top, dir, rel } = where;
  const copies: TreeCopy[] = [];
  try {
    let base: PlanRevision;
    if (args.base !== undefined) {
      const commit = await resolveCommit(top, args.base);
      if (!commit.ok) return { ok: false, code: PLAN_EXIT.error, error: `--base: ${commit.error}` };
      base = { rev: args.base, commit: commit.value, how: "given", exists: false };
    } else {
      const chosen = await defaultBase(top);
      if (!chosen.ok) return { ok: false, code: PLAN_EXIT.error, error: chosen.error };
      base = { ...chosen.value, exists: false };
    }
    const baseTree = await readTreeAt(top, base.commit as string, rel);
    if (!baseTree.ok) return { ok: false, code: PLAN_EXIT.error, error: baseTree.error };
    copies.push(baseTree.value);
    base.exists = baseTree.value.dir !== undefined;

    let head: PlanRevision;
    let headDir: string | undefined;
    const headRev = args.head ?? args.sha;
    if (headRev !== undefined) {
      const commit = await resolveCommit(top, headRev);
      if (!commit.ok) return { ok: false, code: PLAN_EXIT.error, error: `--head: ${commit.error}` };
      if (args.sha && args.sha !== commit.value)
        return {
          ok: false,
          code: PLAN_EXIT.usage,
          error: "--sha must match the planned head revision",
        };
      const tree = await readTreeAt(top, commit.value, rel);
      if (!tree.ok) return { ok: false, code: PLAN_EXIT.error, error: tree.error };
      copies.push(tree.value);
      headDir = tree.value.dir;
      head = { rev: headRev, commit: commit.value, how: "given", exists: headDir !== undefined };
    } else {
      headDir = existsSync(dir) ? dir : undefined;
      head = { rev: null, commit: null, how: "working-tree", exists: headDir !== undefined };
    }

    const before = load(baseTree.value.dir);
    const after = load(headDir);
    // Validation is of the planned configuration only: the base is whatever is in force.
    const validation =
      headDir === undefined
        ? {
            ok: false,
            summary: { errors: 1, warnings: 0 },
            problems: [
              {
                severity: "error" as const,
                code: "no-factory-dir",
                file: rel,
                line: null,
                column: null,
                message: "The proposed revision has no factory configuration.",
                hint: "Restore .factory/factory.yaml or run factory init.",
              },
            ],
          }
        : validateFactory({ dir: headDir, cwd: headDir, seams: rt.seams ?? defaultSeams() });
    const diff = diffConfigs(before?.config, after?.config);
    const files = diffOtherFiles(before?.ws, after?.ws);
    const report: PlanReport = {
      ok: validation.ok,
      factoryDir: rel,
      base,
      head,
      validation: {
        ok: validation.ok,
        errors: validation.summary.errors,
        warnings: validation.summary.warnings,
        problems: validation.problems,
      },
      ...diff,
      files,
      skipped: { base: before?.config.skipped ?? [], head: after?.config.skipped ?? [] },
    };
    return { ok: true, report, top };
  } finally {
    for (const copy of copies) await copy.dispose();
  }
}

/** "owner/name" from a GitHub remote URL (https, ssh or scp-like). */
function repoFromRemote(url: string): string | undefined {
  const m =
    /^(?:https?:\/\/[^/]+\/|ssh:\/\/[^/]+\/|[^@/\s]+@[^:/\s]+:)([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/.exec(
      url.trim(),
    );
  return m ? `${m[1]}/${m[2]}` : undefined;
}

/** A check run takes at most 50 annotations per request; the summary lists every problem. */
const MAX_ANNOTATIONS = 50;

/** The request body of the "Factory config" check run. */
export function checkRunBody(report: PlanReport, sha: string): Record<string, unknown> {
  // Problem files are relative to the directory that holds `.factory/`; annotations want paths
  // from the repository top.
  const prefix = dirname(report.factoryDir) === "." ? "" : `${dirname(report.factoryDir)}/`;
  const annotations = report.validation.problems.slice(0, MAX_ANNOTATIONS).map((p: Problem) => ({
    path: `${prefix}${p.file}`,
    start_line: p.line ?? 1,
    end_line: p.line ?? 1,
    annotation_level: p.severity === "error" ? "failure" : "warning",
    title: p.keyword === undefined ? p.code : `${p.code}:${p.keyword}`,
    message: p.hint === undefined ? p.message : `${p.message}\n\n${p.hint}`,
  }));
  return {
    name: CHECK_TITLE,
    head_sha: sha,
    status: "completed",
    conclusion: report.ok ? "success" : "failure",
    external_id: `factory-config:${(report.base.commit ?? "").slice(0, 12)}..${sha.slice(0, 12)}`,
    output: {
      title: checkTitle(report),
      summary: formatPlanMarkdown(report),
      annotations,
    },
  };
}

async function publish(
  args: PlanArgs,
  rt: PlanRuntime,
  report: PlanReport,
  top: string,
): Promise<{ ok: true; id: number; sha: string } | { ok: false; code: number; error: string }> {
  const usage = (error: string) => ({ ok: false as const, code: PLAN_EXIT.usage, error });
  const token = rt.env.GITHUB_TOKEN;
  if (!token) return usage("--publish needs GITHUB_TOKEN (with checks: write)");
  const sha = args.sha ?? report.head.commit;
  if (sha === null)
    return usage("--publish needs the commit the check run goes on: pass --head <rev> or --sha");
  let repo = args.repo ?? rt.env.GITHUB_REPOSITORY;
  if (!repo) {
    const { execFile } = await import("node:child_process");
    const url = await new Promise<string>((done) => {
      execFile("git", ["-C", top, "remote", "get-url", "origin"], (error, stdout) =>
        done(error ? "" : stdout),
      );
    });
    repo = repoFromRemote(url);
  }
  if (!repo || !/^[\w.-]+\/[\w.-]+$/.test(repo))
    return usage(
      "--publish needs --repo owner/name (no GITHUB_REPOSITORY, no GitHub origin remote)",
    );
  const apiUrl = rt.env.GITHUB_API_URL ?? "https://api.github.com";
  try {
    new URL(apiUrl);
  } catch {
    return usage("GITHUB_API_URL must be a URL");
  }
  const github = createGitHubClient({
    baseUrl: apiUrl,
    tokenProvider: { getToken: async () => ({ ok: true, value: token }) },
    ...(rt.fetch ? { fetch: rt.fetch } : {}),
  });
  const created = await github.request(
    `repos/${repo}/check-runs`,
    (value) => {
      const id = (value as { id?: unknown } | null)?.id;
      if (typeof id !== "number") throw new Error("not a check run");
      return id;
    },
    {
      method: "POST",
      signal: rt.signal ?? new AbortController().signal,
      body: checkRunBody(report, sha),
    },
  );
  if (!created.ok)
    return {
      ok: false,
      code: PLAN_EXIT.error,
      error: `could not post the "${CHECK_TITLE}" check run on ${repo}: ${created.error.message}`,
    };
  return { ok: true, id: created.value, sha };
}

export async function plan(args: PlanArgs, rt: PlanRuntime): Promise<number> {
  const result = await computePlan(args, rt);
  if (!result.ok) {
    rt.err(`factory: ${result.error}\n`);
    return result.code;
  }
  const { report } = result;
  rt.out(
    args.format === "json"
      ? formatPlanJson(report)
      : args.format === "markdown"
        ? formatPlanMarkdown(report)
        : formatPlanText(report),
  );
  let code: number = report.ok ? PLAN_EXIT.ok : PLAN_EXIT.invalid;
  if (args.check && rt.env.GITHUB_STEP_SUMMARY) {
    try {
      appendFileSync(
        rt.env.GITHUB_STEP_SUMMARY,
        `## ${checkTitle(report)}\n\n${formatPlanMarkdown(report)}\n`,
      );
    } catch {
      rt.err("factory: warning: could not write the job summary\n");
    }
  }
  if (args.publish) {
    const posted = await publish(args, rt, report, result.top);
    if (!posted.ok) {
      rt.err(`factory: ${posted.error}\n`);
      // A configuration that doesn't validate stays the more important news.
      if (code === PLAN_EXIT.ok) code = posted.code;
    } else if (args.format === "text")
      rt.out(
        `\nfactory plan: posted the "${CHECK_TITLE}" check run ${posted.id} on ${posted.sha.slice(0, 12)}\n`,
      );
  }
  return code;
}
