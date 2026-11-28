/**
 * `factory up --agents` in process for the Wave 4 wiring tests (P2-48): a forge in memory over a
 * real bare repository, the fake git proxy, and a `.factory/` written per test. A checkout can be
 * started more than once (a restart over the same state directory). No agent runs: an attempt
 * finds no harness, unless a test passes its own.
 */
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { FactoryEvent } from "@agentrail/contracts";
import { serveNode } from "@agentrail/server/serve-node";
import { openSqlite } from "@agentrail/store";
import { type FakeGitProxy, startFakeGitProxy } from "../../../agent-stage/test/fake-git-proxy.ts";
import { startUp, type UpRuntime, type UpStarted } from "../../src/up.ts";
import type { AgentsRuntime } from "../../src/up-agents.ts";
import type { UpArgs } from "../../src/up-args.ts";
import { type AgentForge, agentForge } from "../agent-forge.ts";

const sqliteOpen = (
  process.versions.bun
    ? await import("@agentrail/store/sqlite-bun")
    : await import("@agentrail/store/sqlite-node")
).open;

export const SLUG = "acme/widget";
export const BOT = "acme-factory[bot]";
export const OWNER = "tester";

const LOCAL_POOL = "{ providers: [{ type: local, isolation: direct }] }";
export const factoryYaml = (extra = "") => `apiVersion: factory/v1beta1
kind: Factory
metadata: { name: acme }
spec:
  intake:
    sources:
      - id: issues
        type: github.issue_labeled
        filter: { label: factory, repos: [${SLUG}] }
        workflow: acme.triage
  pools:
    workers: ${LOCAL_POOL}
  routing: [{ default: workers }]
  defaults: { runner: default, harness: claude-code }
${extra}`;
export const RUNNER_YAML = `apiVersion: factory/v1beta1
kind: Runner
metadata: { name: default }
spec:
  verify_commands: { test: "true" }
`;
export const workflowYaml = (profile?: string) => `apiVersion: factory/v1beta1
kind: WorkflowTemplate
metadata: { name: acme.triage, version: 1 }
spec:
  artifacts: { change: { type: git/change } }
  stages:
    - id: implement
      kind: agent
      agent: implement
${profile ? `      profile: ${profile}\n` : ""}      permissions: workspace_write
      outputs: [change]
`;

export type Checkout = {
  dir: string;
  checkout: string;
  stateDir: string;
  forge: AgentForge;
  proxy: FakeGitProxy;
  warnings: string[];
  /** `factory up` on this checkout; closed by `dispose`. */
  start(options?: {
    team?: boolean;
    args?: Partial<UpArgs>;
    rt?: Partial<AgentsRuntime>;
  }): Promise<UpStarted>;
  dispose(): Promise<void>;
};

/** A checkout whose `.factory/` holds `files` (paths under `.factory/`). */
export async function checkout(options: {
  files?: Record<string, string>;
  /** Team mode's sockets live in the state directory: a short path (macOS allows 104 bytes). */
  short?: boolean;
}): Promise<Checkout> {
  const dir = await mkdtemp(join(options.short ? "/tmp" : tmpdir(), "sf-p2-48-"));
  const forge = await agentForge({
    dir,
    slug: SLUG,
    bot: BOT,
    files: { "README.md": "# widget\n" },
  });
  forge.grant(OWNER, "write");
  const proxy = await startFakeGitProxy(forge.bare);
  const root = join(dir, "checkout");
  const files = {
    "factory.yaml": factoryYaml(),
    "runners/default.yaml": RUNNER_YAML,
    "workflows/acme.yaml": workflowYaml(),
    ...options.files,
  };
  for (const [path, text] of Object.entries(files)) {
    await mkdir(dirname(join(root, ".factory", path)), { recursive: true });
    await writeFile(join(root, ".factory", path), text);
  }
  const stateDir = join(root, ".factory-local");
  await mkdir(stateDir, { recursive: true, mode: 0o700 });
  const warnings: string[] = [];
  const started: UpStarted[] = [];
  return {
    dir,
    checkout: root,
    stateDir,
    forge,
    proxy,
    warnings,
    async start(o = {}) {
      const rt: UpRuntime = {
        serve: serveNode,
        openStore: (path) => openSqlite(sqliteOpen, path),
        cwd: root,
        out: () => {},
        err: (text) => warnings.push(text.trim()),
        stop: new Promise(() => {}),
        agents: {
          connection: forge.connection,
          bot: {
            login: BOT,
            principal: { kind: "bot", id: BOT, displayName: BOT },
            git: { name: BOT, email: "4242+acme-factory[bot]@users.noreply.github.com" },
          },
          env: { PATH: process.env.PATH, ANTHROPIC_API_KEY: "test-token-anthropic" },
          gitProxy: proxy,
          gitCredential: async () => ({
            ok: true,
            value: { token: "test-token-upstream", expiresAt: Date.now() + 3_600_000 },
          }),
          harnesses: () => ({}),
          cloneUrl: () => forge.bare,
          intervalMs: 3_600_000,
          pollMs: 50,
          transport: async (url) => {
            throw new Error(`unexpected outbound call to ${url.origin}`);
          },
          ...(o.team ? { serveWorkers: { machineKey: () => "machine:test-p2-48" } } : {}),
          ...o.rt,
        },
      };
      const result = await startUp(
        {
          port: 0,
          stateDir,
          webDir: undefined,
          demo: false,
          agents: true,
          owner: OWNER,
          ...(o.team ? { serveWorkers: true } : { devUnsafeLocalSandbox: true }),
          ...o.args,
        },
        rt,
      );
      if (!result.ok) throw new Error(result.message);
      started.push(result.started);
      return result.started;
    },
    async dispose() {
      for (const s of started.splice(0)) await s.close();
      await proxy.stop();
      await rm(dir, { recursive: true, force: true });
    },
  };
}

/** Every event in the store `started` serves, in log order. */
export async function allEvents(started: UpStarted): Promise<FactoryEvent[]> {
  await started.source.sync();
  const out: FactoryEvent[] = [];
  let after: FactoryEvent["id"] | undefined;
  for (;;) {
    const page = await started.source.events({ limit: 500, ...(after ? { after } : {}) });
    if (!page.ok) return out;
    out.push(...page.events);
    if (page.events.length < 500) return out;
    after = page.events.at(-1)?.id;
  }
}

/** A clock pinned to `at` that moves with real time. */
export function clockFrom(at: number): () => number {
  const offset = at - Date.now();
  return () => Date.now() + offset;
}
