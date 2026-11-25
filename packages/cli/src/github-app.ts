import { execFile } from "node:child_process";
import { promisify } from "node:util";
import {
  type CredentialStore,
  createAppFromManifest,
  enterpriseServer,
  fileCredentialStore,
  type GitHubAppError,
  type GitHubHost,
  type Result,
  waitForInstallation,
} from "@agentrail/github-app";

export function unwrap<T>(result: Result<T, GitHubAppError>): T {
  if (!result.ok) throw Error(result.error.message);
  return result.value;
}

export async function selectApp(store: CredentialStore, slug?: string) {
  const { apps } = unwrap(await store.list());
  const choices = apps.filter((app) => slug === undefined || slug === app.slug);
  if (choices.length !== 1)
    throw Error(
      choices.length
        ? "Multiple GitHub Apps match; select a unique slug"
        : "No matching local GitHub App",
    );
  return choices[0] as (typeof apps)[number];
}

async function openBrowser(url: string) {
  const exec = promisify(execFile);
  if (process.platform === "win32") await exec("cmd.exe", ["/d", "/c", "start", '""', url]);
  else await exec(process.platform === "darwin" ? "open" : "xdg-open", [url]);
}

interface Runtime {
  store?: CredentialStore;
  host?: GitHubHost;
  openBrowser?: (url: string) => Promise<void>;
  out: (line: string) => void;
  err: (line: string) => void;
}
export const APP_USAGE =
  "factory github-app create [--org <org>] [--preset 1a|1b] [--webhook-url <url>] [--ghes <host>] [--name <name>] [--no-wait]\n  factory github-app list\n  factory github-app delete <slug>";
export async function githubApp(argv: readonly string[], rt: Runtime): Promise<number> {
  const [cmd, ...args] = argv;
  const store = rt.store ?? fileCredentialStore();
  const usage = () => {
    rt.err(APP_USAGE);
    return 2;
  };
  try {
    if (cmd === "list" && !args.length) {
      const { apps, problems } = unwrap(await store.list());
      for (const app of apps)
        rt.out(`${app.slug}@${app.host}\t${app.installationId ?? "installation pending"}`);
      for (const problem of problems) rt.err(problem.error.message);
      return problems.length ? 1 : 0;
    }
    if (cmd === "delete" && args.length === 1) {
      const app = await selectApp(store, args[0]);
      if (!unwrap(await store.delete(app))) throw Error("App already removed");
      const owner =
        app.owner.type === "Organization"
          ? `/organizations/${encodeURIComponent(app.owner.login)}`
          : "";
      rt.out(
        `Removed local credentials. To delete the GitHub App, open ${app.webBaseUrl}${owner}/settings/apps/${app.slug}/advanced and choose Delete GitHub App.`,
      );
      return 0;
    }
    if (cmd !== "create") return usage();
    const flags = new Map<string, string>();
    let wait = true;
    for (let i = 0; i < args.length; i++) {
      const flag = args[i];
      if (flag === "--no-wait") {
        wait = false;
        continue;
      }
      const value = args[++i];
      if (
        !flag ||
        !["--org", "--preset", "--webhook-url", "--ghes", "--name"].includes(flag) ||
        !value ||
        value.startsWith("--")
      )
        return usage();
      flags.set(flag, value);
    }
    const preset = flags.get("--preset") ?? "1a";
    if (preset !== "1a" && preset !== "1b") return usage();
    const org = flags.get("--org"),
      ghes = flags.get("--ghes"),
      name = flags.get("--name"),
      webhook = flags.get("--webhook-url");
    if (ghes && !/^[\w.-]+(:\d+)?$/.test(ghes)) return usage();
    const host = ghes ? enterpriseServer(ghes) : rt.host;
    const created = unwrap(
      await createAppFromManifest({
        owner: org ? { kind: "organization", org } : { kind: "user" },
        manifest: {
          preset,
          ...(name ? { name } : {}),
          ...(webhook ? { webhook: { url: webhook } } : {}),
        },
        ...(host ? { host } : {}),
        openBrowser: rt.openBrowser ?? openBrowser,
        print: rt.out,
      }),
    );
    unwrap(await store.put(created.credentials));
    rt.out(`Install ${created.credentials.slug}: ${created.installUrl}`);
    if (wait) {
      const installation = unwrap(await waitForInstallation({ app: created.credentials }));
      unwrap(await store.put({ ...created.credentials, installationId: installation.id }));
      rt.out(`Saved installation ${installation.id}.`);
    }
    return 0;
  } catch (error) {
    rt.err(error instanceof Error ? error.message : "GitHub App command failed");
    return 1;
  }
}
