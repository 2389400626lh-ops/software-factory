import { readFileSync } from "node:fs";
import { join } from "node:path";
import { appTokenProvider, staticToken } from "@agentrail/github";
import {
  type CredentialStore,
  fileCredentialStore,
  GITHUB_COM,
  listInstallations,
} from "@agentrail/github-app";
import { type Connection, createPoller, repository } from "@agentrail/intake";
import type { CoreSource } from "@agentrail/server";
import type { VerifyPullRequest } from "@agentrail/verify";
import { parse } from "yaml";
import { selectApp, unwrap } from "./github-app.ts";
import type { UpArgs } from "./up-args.ts";

export interface VerifyRuntime {
  connection?: Connection;
  credentials?: CredentialStore;
  makeVerifier?: (connection: Connection, source: CoreSource) => VerifyPullRequest;
  intervalMs?: number;
}
export async function upConnection(
  slug?: string,
  store = fileCredentialStore(),
  token = process.env.GITHUB_TOKEN,
): Promise<Connection> {
  if (token && !slug)
    return {
      host: "github.com",
      baseUrl: GITHUB_COM.apiBaseUrl,
      tokenProvider: staticToken(token),
    };
  const app = unwrap(await store.get(await selectApp(store, slug)));
  let installationId = app.installationId;
  if (installationId === null) {
    const installations = unwrap(await listInstallations({ app }));
    if (installations.length !== 1 || !installations[0])
      throw Error("Expected one GitHub App installation; install the app first");
    installationId = installations[0].id;
    unwrap(await store.put({ ...app, installationId }));
  }
  return {
    host: app.host,
    baseUrl: app.apiBaseUrl,
    tokenProvider: appTokenProvider({
      appId: app.clientId,
      installationId,
      privateKeyPem: app.privateKey.expose(),
      baseUrl: app.apiBaseUrl,
    }),
  };
}

function configuredRepos(root: string) {
  const config = parse(readFileSync(join(root, ".factory", "factory.yaml"), "utf8"));
  const repos: string[] = [];
  for (const source of config?.spec?.intake?.sources ?? []) {
    if (source.type !== "github.pull_request") continue;
    const configured = source.filter?.repos ?? (source.filter?.repo ? [source.filter.repo] : []);
    if (!Array.isArray(configured)) throw Error("filter.repos must be a list");
    repos.push(...configured.map(repository));
  }
  if (!repos.length)
    throw Error("Set filter.repos on a github.pull_request source or pass --repo owner/name");
  return repos;
}
export async function prepareVerify(
  args: UpArgs,
  configRoot: string,
  stateDir: string,
  source: CoreSource,
  rt: VerifyRuntime,
  warn: (message: string) => void,
) {
  const repos = args.repos?.length ? args.repos : configuredRepos(configRoot);
  const connection = rt.connection ?? (await upConnection(args.app, rt.credentials));
  // P1-12 integration point: construct createPullRequestVerifier with the connection and source here.
  const verify =
    rt.makeVerifier?.(connection, source) ??
    (async () => ({ ok: false as const, error: "verify pipeline not wired" }));
  if (!rt.makeVerifier) warn("verify pipeline not wired");
  const poller = createPoller({
    ...connection,
    repos,
    cursorPath: join(stateDir, `intake-${encodeURIComponent(connection.host)}.json`),
    verify,
    source,
    onError: warn,
  });
  let timer: ReturnType<typeof setTimeout> | undefined;
  let closed = false;
  async function tick() {
    try {
      await poller.poll();
    } catch {
      warn("Could not persist intake cursor");
    }
    if (!closed) timer = setTimeout(tick, rt.intervalMs ?? 30_000);
  }
  return {
    start: () => void tick(),
    actions: (id: string, request: { gate?: string }) =>
      poller.rerun(id, request.gate ? [request.gate] : []),
    async close() {
      closed = true;
      clearTimeout(timer);
      await poller.close();
    },
  };
}
