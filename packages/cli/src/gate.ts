/**
 * `factory gate run --pr N`: verifies one pull request with @agentrail/verify's pipeline, the
 * same one `factory up` and the GitHub Action use.
 *
 * - Auth: `GITHUB_TOKEN` (an Actions token can create check runs with `checks: write`) against
 *   `GITHUB_API_URL` (default https://api.github.com), else a GitHub App stored by
 *   `factory github-app create` (P1-11's credential store).
 * - Configuration: `.factory/` at the PR's base commit, read with validate's own loader.
 * - Events go to an event store: the state directory's SQLite file with `--state-dir`, else an
 *   in-memory one. `--ledger-out` writes the run's ledger entry as JSONL, with GitHub Actions
 *   provenance when `GITHUB_RUN_ID` is set.
 * - Exit codes: `GATE_EXIT` in gate-args.ts.
 */
import { execFile } from "node:child_process";
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { promisify } from "node:util";
import type { EvidenceCard, LedgerProvenance } from "@agentrail/contracts";
import type { GatePassOutcome } from "@agentrail/gates";
import {
  appTokenProvider,
  createGitHubClient,
  type GitHubClient,
  renderEvidenceCard,
  type TokenProvider,
} from "@agentrail/github";
import type { CredentialStore } from "@agentrail/github-app";
import { type CatalogEntry, createProxyJudgeModel } from "@agentrail/judge";
import { exportJsonl, projectLedger } from "@agentrail/ledger";
import { loopbackHttpOrigin } from "@agentrail/net";
import {
  actionLedgerEntry,
  baseConfigLoader,
  createPullRequestVerifier,
  directoryEvidenceSink,
  type GitAuth,
  type JudgeAccess,
  sourceVerifyLog,
  type VerifyOutcome,
  type VerifyResult,
  verifyRunIdFor,
} from "@agentrail/verify";
import { GATE_EXIT, type GateRunArgs } from "./gate-args.ts";
import { loadFactoryConfig } from "./gate-config.ts";
import { allEvents, openLog, type StoreRuntime } from "./ledger.ts";

const exec = promisify(execFile);

export interface GateRuntime extends StoreRuntime {
  /** The process environment (GITHUB_TOKEN, GITHUB_API_URL, GITHUB_RUN_ID, ...). */
  env: Readonly<Record<string, string | undefined>>;
  /** Stored GitHub Apps, for when GITHUB_TOKEN is unset. */
  credentials?: () => CredentialStore | Promise<CredentialStore>;
  /** Docker container names start with this (default "agentrail-verifier"). */
  containerPrefix?: string;
  signal?: AbortSignal;
  /** How often external-check gates poll GitHub (default 5 s). */
  githubPollMs?: number;
  fetch?: (url: URL, init: RequestInit) => Promise<Response>;
}

/** The exit code for a gate pass outcome. */
export function exitCodeOf(outcome: GatePassOutcome): number {
  return outcome === "satisfied"
    ? GATE_EXIT.satisfied
    : outcome === "failed"
      ? GATE_EXIT.failed
      : GATE_EXIT.error;
}

/** "owner/name" from a GitHub remote URL (https, ssh or scp-like). */
export function repoFromRemote(url: string): string | undefined {
  const m =
    /^(?:https?:\/\/[^/]+\/|ssh:\/\/[^/]+\/|[^@/\s]+@[^:/\s]+:)([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/.exec(
      url.trim(),
    );
  return m ? `${m[1]}/${m[2]}` : undefined;
}

async function gitOutput(cwd: string, args: string[]): Promise<string | undefined> {
  try {
    const { stdout } = await exec("git", ["-C", cwd, ...args], {
      env: { PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: "1" },
    });
    return stdout.trim();
  } catch {
    return undefined;
  }
}

type Auth = { tokens: TokenProvider; describe: string };

async function authFor(
  args: GateRunArgs,
  rt: GateRuntime,
  apiUrl: string,
  host: string,
): Promise<Auth | string> {
  const token = rt.env.GITHUB_TOKEN;
  if (token) {
    // Not `staticToken`: that one is read-only, and the check run is a write.
    return {
      tokens: { getToken: async () => ({ ok: true, value: token }) },
      describe: "GITHUB_TOKEN",
    };
  }
  if (!rt.credentials)
    return "set GITHUB_TOKEN, or store a GitHub App with `factory github-app create`";
  const store = await rt.credentials();
  const listed = await store.list();
  if (!listed.ok) return `reading stored GitHub Apps: ${listed.error.message}`;
  const apps = listed.value.apps.filter(
    (a) => a.host === host && (args.app === undefined || a.slug === args.app),
  );
  if (apps.length === 0)
    return args.app
      ? `no stored GitHub App ${args.app} for ${host}`
      : `set GITHUB_TOKEN, or store a GitHub App for ${host} with \`factory github-app create\``;
  if (apps.length > 1)
    return `several GitHub Apps are stored for ${host} (${apps.map((a) => a.slug).join(", ")}); pick one with --app`;
  const app = apps[0] as (typeof apps)[number];
  if (app.installationId === null)
    return `GitHub App ${app.slug} is not installed yet; install it, then run \`factory github-app list\``;
  const full = await store.get({ host, slug: app.slug });
  if (!full.ok) return `reading GitHub App ${app.slug}: ${full.error.message}`;
  return {
    tokens: appTokenProvider({
      baseUrl: apiUrl,
      ...(rt.fetch ? { fetch: rt.fetch } : {}),
      appId: full.value.id,
      installationId: app.installationId,
      privateKeyPem: full.value.privateKey.expose(),
    }),
    describe: `GitHub App ${app.slug}`,
  };
}

/** Git credentials for the host-side fetches, sent only to the forge's own origin. */
export function gitAuthFor(tokens: TokenProvider, serverUrl: string): GitAuth {
  const origin = new URL(serverUrl).origin;
  return async (url, signal) => {
    if (url.origin !== origin) return undefined;
    const token = await tokens.getToken(signal);
    if (!token.ok) return undefined;
    const basic = btoa(`x-access-token:${token.value}`);
    return { authorization: `Basic ${basic}` };
  };
}

/** The judge, only when model-proxy access and a model catalog are both configured. */
export function judgeFrom(env: GateRuntime["env"]): JudgeAccess | string | undefined {
  const url = env.FACTORY_JUDGE_PROXY_URL;
  const token = env.FACTORY_JUDGE_PROXY_TOKEN;
  const catalog = env.FACTORY_JUDGE_CATALOG;
  if (!url && !token && !catalog) return undefined;
  if (!url || !token || !catalog)
    return "the judge needs FACTORY_JUDGE_PROXY_URL, FACTORY_JUDGE_PROXY_TOKEN and FACTORY_JUDGE_CATALOG together";
  if (URL.parse(url)?.protocol !== "https:" && !loopbackHttpOrigin(url))
    return "FACTORY_JUDGE_PROXY_URL needs an HTTPS URL or a loopback HTTP origin with a port";
  let entries: CatalogEntry[];
  try {
    const parsed: unknown = JSON.parse(catalog);
    if (
      !Array.isArray(parsed) ||
      parsed.length === 0 ||
      !parsed.every(
        (e) =>
          typeof e === "object" &&
          e !== null &&
          typeof (e as { vendor?: unknown }).vendor === "string" &&
          typeof (e as { model?: unknown }).model === "string",
      )
    )
      throw new Error();
    entries = parsed as CatalogEntry[];
  } catch {
    return 'FACTORY_JUDGE_CATALOG must be a JSON list such as [{"vendor":"openai","model":"gpt-6.2"}]';
  }
  return { model: createProxyJudgeModel({ proxyUrl: url, token }), catalog: entries };
}

function provenanceFrom(
  env: GateRuntime["env"],
  repo: string,
): Omit<LedgerProvenance, "node"> | undefined {
  const id = env.GITHUB_RUN_ID;
  if (!id || !/^\d+$/.test(id)) return undefined;
  const actionsRepo = env.GITHUB_REPOSITORY ?? repo;
  const attempt = env.GITHUB_RUN_ATTEMPT;
  const server = env.GITHUB_SERVER_URL ?? "https://github.com";
  return {
    kind: "github_action",
    repo: actionsRepo,
    workflowRunId: Number(id),
    ...(attempt && /^\d+$/.test(attempt) ? { workflowRunAttempt: Number(attempt) } : {}),
    url: `${server.replace(/\/+$/, "")}/${actionsRepo}/actions/runs/${id}`,
  };
}

function describe(result: VerifyResult, pr: number): string {
  if (!result.ok) return `factory gate run: PR #${pr}: error: ${result.error}\n`;
  const v = result.value;
  if (v.status === "skipped")
    return `factory gate run: PR #${pr} skipped (${v.reason}): ${v.detail}\n`;
  return `factory gate run: PR #${pr} ${v.outcome} (run ${v.runId}, pass ${v.passId}, head ${v.headSha.slice(0, 12)}${v.checkRunId === undefined ? ", no check run" : `, check run ${v.checkRunId}`})\n`;
}

function gateLines(card: EvidenceCard): string {
  return card.gates
    .map(
      (g) =>
        `  ${(g.result ?? g.state).padEnd(12)} ${g.name} (${g.enforcement})${g.summary ? `: ${g.summary}` : ""}\n`,
    )
    .join("");
}

export async function gateRun(args: GateRunArgs, rt: GateRuntime): Promise<number> {
  const signal = rt.signal ?? new AbortController().signal;
  const repo =
    args.repo ?? repoFromRemote((await gitOutput(rt.cwd, ["remote", "get-url", "origin"])) ?? "");
  if (!repo) {
    rt.err("factory: gate run needs --repo owner/name (no GitHub origin remote here)\n");
    return GATE_EXIT.usage;
  }
  const apiUrl = rt.env.GITHUB_API_URL ?? "https://api.github.com";
  const serverUrl = rt.env.GITHUB_SERVER_URL ?? "https://github.com";
  let host: string;
  try {
    host = new URL(serverUrl).host;
    new URL(apiUrl);
  } catch {
    rt.err("factory: GITHUB_API_URL and GITHUB_SERVER_URL must be URLs\n");
    return GATE_EXIT.usage;
  }
  const auth = await authFor(args, rt, apiUrl, host);
  if (typeof auth === "string") {
    rt.err(`factory: ${auth}\n`);
    return GATE_EXIT.usage;
  }
  const judge = judgeFrom(rt.env);
  if (typeof judge === "string") {
    rt.err(`factory: ${judge}\n`);
    return GATE_EXIT.usage;
  }
  const github: GitHubClient = createGitHubClient({
    baseUrl: apiUrl,
    tokenProvider: auth.tokens,
    ...(rt.fetch ? { fetch: rt.fetch } : {}),
  });
  const gitAuth = gitAuthFor(auth.tokens, serverUrl);
  const provenance = provenanceFrom(rt.env, repo);
  const node = provenance
    ? `gha-${provenance.workflowRunId}-${provenance.workflowRunAttempt ?? 1}`
    : "local";
  const stateDir = args.stateDir === undefined ? undefined : resolve(rt.cwd, args.stateDir);
  const localRepo = await gitOutput(rt.cwd, ["rev-parse", "--absolute-git-dir"]);

  let log: Awaited<ReturnType<typeof openLog>>;
  try {
    log = await openLog(rt, stateDir, { node });
  } catch (error) {
    rt.err(
      `factory: cannot open the event store${stateDir ? ` in ${stateDir}` : ""}: ${String(error)}\n`,
    );
    return GATE_EXIT.error;
  }
  try {
    const cards: EvidenceCard[] = [];
    // The pass behind the card: the new one, or the earlier one an already verified head reuses.
    let shown: Extract<VerifyOutcome, { status: "verified" }> | undefined;
    const verify = createPullRequestVerifier({
      github,
      host,
      loadConfig: baseConfigLoader((dir) => loadFactoryConfig(dir), {
        ...(localRepo ? { localRepo } : {}),
        gitAuth,
      }),
      log: sourceVerifyLog(log.source),
      verifier: {
        isolation: args.isolation,
        gitAuth,
        ...(rt.containerPrefix ? { containerPrefix: rt.containerPrefix } : {}),
      },
      ...(stateDir ? { evidence: directoryEvidenceSink(resolve(stateDir, "evidence")) } : {}),
      ...(judge ? { judge } : {}),
      ...(rt.githubPollMs === undefined ? {} : { githubPollMs: rt.githubPollMs }),
      ...(provenance?.url ? { detailsUrl: () => provenance.url } : {}),
      onWarning: (text) => rt.err(`factory: warning: ${text}\n`),
      onEvidenceCard: (card, outcome) => {
        cards.push(card);
        shown = outcome;
      },
    });
    const result = await verify(
      { repo, number: args.pr, ...(args.headSha ? { headSha: args.headSha } : {}) },
      { signal, ...(args.rerun ? { rerun: [] } : {}) },
    );

    // The exit code; an already verified head keeps its earlier outcome's. The run is the one
    // the pipeline used (a reopened PR's is not the first period's).
    const runId = shown?.runId ?? (await verifyRunIdFor(host, repo, args.pr));
    let code: number = GATE_EXIT.error;
    if (result.ok && result.value.status === "verified") code = exitCodeOf(result.value.outcome);
    else if (result.ok && result.value.status === "skipped") {
      code = GATE_EXIT.satisfied;
      if (result.value.reason === "already_verified")
        code = shown === undefined ? GATE_EXIT.error : exitCodeOf(shown.outcome);
    }

    if (args.json) rt.out(`${JSON.stringify(result)}\n`);
    else {
      rt.out(describe(result, args.pr));
      for (const card of cards) rt.out(gateLines(card));
    }
    const summaryFile = rt.env.GITHUB_STEP_SUMMARY;
    if (summaryFile)
      for (const card of cards)
        try {
          const rendered = renderEvidenceCard(card);
          appendFileSync(summaryFile, `## ${rendered.title}\n\n${rendered.summary}\n\n`);
        } catch {
          rt.err("factory: warning: could not write the job summary\n");
        }

    if (args.ledgerOut) {
      const entries = projectLedger(
        await allEvents(log.source),
        provenance ? { provenance } : {},
      ).filter((e) => e.runId === runId);
      const out = resolve(rt.cwd, args.ledgerOut);
      try {
        mkdirSync(dirname(out), { recursive: true });
        const verified =
          result.ok &&
          (result.value.status === "verified"
            ? result.value
            : result.value.reason === "already_verified"
              ? shown
              : undefined);
        writeFileSync(
          out,
          exportJsonl(
            entries.map((entry) =>
              actionLedgerEntry(
                entry,
                verified && verified.runId === entry.runId ? verified.headSha : undefined,
              ),
            ),
          ),
        );
        if (!args.json)
          rt.out(
            `factory gate run: wrote ${entries.length} ledger entr${entries.length === 1 ? "y" : "ies"} to ${args.ledgerOut}\n`,
          );
      } catch (error) {
        rt.err(`factory: cannot write ${args.ledgerOut}: ${String(error)}\n`);
        return GATE_EXIT.error;
      }
    }
    return code;
  } finally {
    await log.close();
  }
}
