import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";

export type Mode = "solo" | "coordinator" | "replica" | "remote";

function privateHttpHost(host: string) {
  if (["127.0.0.1", "[::1]", "localhost"].includes(host) || host.endsWith(".ts.net")) return true;
  const cgnat = /^100\.(\d+)\.\d+\.\d+$/.exec(host);
  return cgnat !== null && Number(cgnat[1]) >= 64 && Number(cgnat[1]) <= 127;
}

export function connectionConfig(argv: string[], defaultState: string, cwd = process.cwd()) {
  const { values } = parseArgs({
    args: argv.filter((arg) => arg !== "--"),
    options: {
      mode: { type: "string" },
      replica: { type: "boolean" },
      demo: { type: "boolean" },
      "state-dir": { type: "string" },
      "owner-socket": { type: "string" },
      "coordinator-url": { type: "string" },
      "replica-url": { type: "string" },
      "tailnet-socket": { type: "string" },
      repo: { type: "string", multiple: true },
      "project-dir": { type: "string" },
    },
  });
  const stateDir = resolve(cwd, values["state-dir"] ?? defaultState);
  function defaultMode(): Mode {
    if (values.replica || values["replica-url"]) return "replica";
    if (values["coordinator-url"]) return "remote";
    if (existsSync(join(stateDir, "replica.json"))) return "replica";
    if (existsSync(join(stateDir, "coordinator.json"))) return "coordinator";
    return "solo";
  }
  const mode = values.mode ?? defaultMode();
  if (mode !== "solo" && mode !== "coordinator" && mode !== "replica" && mode !== "remote")
    throw new Error("Unknown connection mode");
  if ((values.replica && mode !== "replica") || (values.demo && mode !== "solo"))
    throw new Error("Conflicting connection options");
  if (
    (values["coordinator-url"] && mode !== "remote") ||
    (values["replica-url"] && mode !== "replica")
  )
    throw new Error("The connection URL does not match the selected mode");
  let origin: string | undefined;
  if (mode === "replica" || mode === "remote") {
    const raw =
      mode === "replica"
        ? (values["replica-url"] ?? "http://127.0.0.1:7348")
        : values["coordinator-url"];
    if (!raw || !URL.canParse(raw))
      throw new Error("A valid coordinator or replica URL is required");
    const url = new URL(raw);
    if (
      !["http:", "https:"].includes(url.protocol) ||
      url.href !== `${url.origin}/` ||
      (mode === "replica" && (url.protocol !== "http:" || url.hostname !== "127.0.0.1"))
    )
      throw new Error("Expected an HTTP origin, on loopback for a replica");
    if (mode === "remote" && url.protocol === "http:" && !privateHttpHost(url.hostname))
      throw new Error(
        "Remote HTTP requires a loopback or Tailscale host. Use HTTPS for public hosts.",
      );
    origin = url.origin;
  }
  const coordinatorArgs = ["--agents", "--serve-workers"];
  if (values["tailnet-socket"])
    coordinatorArgs.push("--tailnet-socket", resolve(cwd, values["tailnet-socket"]));
  for (const repo of values.repo ?? []) coordinatorArgs.push("--repo", repo);
  return {
    mode: mode as Mode,
    stateDir,
    origin,
    demo: values.demo === true,
    coordinatorArgs,
    projectDir: values["project-dir"] && resolve(cwd, values["project-dir"]),
    ownerSocket:
      mode === "replica" || mode === "coordinator"
        ? resolve(cwd, values["owner-socket"] ?? join(stateDir, "owner.sock"))
        : undefined,
  };
}
