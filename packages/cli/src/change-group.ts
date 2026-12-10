import { lstat, readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { type ChangeGroup, topologicalMergeOrder } from "@agentrail/change-groups";
import { send } from "@agentrail/net";
import { CHANGE_GROUP_PATH } from "@agentrail/server";
import { DEFAULT_RUN_URL } from "./run-args.ts";
import { OWNER_SOCKET_HEADERS, OWNER_SOCKET_TIMEOUT_MS, ownerSocketPath } from "./team-client.ts";
import { isRec } from "./util.ts";

export const CHANGE_GROUP_USAGE = `factory change-group create <manifest.json>
factory change-group list
factory change-group show <group>
factory change-group approve <group> <repo> <risk-tier> <manifest-digest>
factory change-group apply <group>
factory change-group apply <group> stop|compensate <partial-digest>
factory change-group apply <group> prepare-reverts|execute-reverts
factory change-group approve <group> <repo> <risk-tier> <revert-artifact-hash> --revert-base <sha>

All commands accept --json and either --url <coordinator-origin> or --state-dir <dir>.`;

type ChangeGroupArgs = {
  method: "GET" | "POST";
  path: string;
  file?: string;
  body?: Record<string, unknown>;
  url?: string;
  stateDir?: string;
  json: boolean;
};

export function parseChangeGroupArgs(
  argv: string[],
):
  | { command: "change-group"; args: ChangeGroupArgs }
  | { command: "change-group-help" }
  | { command: "error"; message: string } {
  if (argv.includes("--help") || argv.includes("-h")) return { command: "change-group-help" };
  try {
    const { positionals, values } = parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        url: { type: "string" },
        "state-dir": { type: "string" },
        json: { type: "boolean" },
        "revert-base": { type: "string" },
      },
    });
    const [verb, id, repo, riskTier, pin] = positionals;
    if (values.url !== undefined && values["state-dir"] !== undefined)
      throw Error("Use either --url or --state-dir");
    const request = (
      method: ChangeGroupArgs["method"],
      path: string,
      payload: Pick<ChangeGroupArgs, "body" | "file"> = {},
    ) => ({
      command: "change-group" as const,
      args: {
        method,
        path,
        ...payload,
        ...(values.url !== undefined && { url: values.url }),
        ...(values["state-dir"] !== undefined && { stateDir: values["state-dir"] }),
        json: values.json ?? false,
      },
    });
    const path = id && CHANGE_GROUP_PATH + "/" + encodeURIComponent(id);
    const revertBase = values["revert-base"];
    if (verb === "approve" && path && repo && pin && positionals.length === 5) {
      if (riskTier !== "low" && riskTier !== "medium" && riskTier !== "high")
        throw Error("risk tier must be low, medium or high");
      return revertBase
        ? request("POST", path + "/reverts/approve", {
            body: {
              repoId: repo,
              riskTier,
              revertArtifactHash: pin,
              currentLiveHeadSha: revertBase,
            },
          })
        : request("POST", path + "/approve", {
            body: { repoId: repo, riskTier, manifestDigest: pin },
          });
    }
    if (revertBase !== undefined) throw Error("--revert-base is only for revert approval");
    if (verb === "list" && positionals.length === 1) return request("GET", CHANGE_GROUP_PATH);
    if (verb === "create" && id && positionals.length === 2)
      return request("POST", CHANGE_GROUP_PATH, { file: id });
    if (verb === "show" && path && positionals.length === 2) return request("GET", path);
    if (verb === "apply" && path) {
      if (positionals.length === 2) return request("POST", path + "/apply");
      if ((repo === "stop" || repo === "compensate") && riskTier && positionals.length === 4)
        return request("POST", path + "/decision", {
          body: { choice: repo, partialDigest: riskTier },
        });
      if (repo === "prepare-reverts" && positionals.length === 3)
        return request("POST", path + "/reverts");
      if (repo === "execute-reverts" && positionals.length === 3)
        return request("POST", path + "/reverts/execute");
    }
  } catch (error) {
    return {
      command: "error",
      message: error instanceof Error ? error.message : CHANGE_GROUP_USAGE,
    };
  }
  return { command: "error", message: CHANGE_GROUP_USAGE };
}

interface ChangeGroupRuntime {
  cwd: string;
  env: Readonly<Record<string, string | undefined>>;
  out(text: string): void;
  err(text: string): void;
  fetch?: typeof fetch;
}

function show(group: ChangeGroup) {
  const { manifest, state, digest, partialDigest } = group;
  const summary = [`${manifest.groupId}  ${state}`, `Manifest digest ${digest}`];
  if (group.reason) summary.push(`Reason ${group.reason}`);
  if (partialDigest) summary.push(`Partial digest ${partialDigest}`);
  for (const repo of topologicalMergeOrder(manifest)) {
    const m = manifest.members.find((member) => member.repoId === repo)!;
    const record = group.members.find((member) => member.repoId === repo);
    summary.push(
      `  ${repo} ${m.targetRef} [${m.riskTier}, ${record?.status ?? "pending"}]`,
      `    base ${m.expectedBaseSha}`,
      `    head ${m.headSha}`,
      `    artifact ${m.artifactHash}`,
    );
    if (m.runId) summary.push(`    run ${m.runId}`);
    if (m.dependsOn.length) summary.push(`    depends on ${m.dependsOn.join(", ")}`);
    if (record?.revert)
      summary.push(
        `    revert ${record.revert.run.revertArtifactHash} at ${record.revert.run.currentLiveHeadSha}`,
      );
  }
  return summary.join("\n");
}

async function request(args: ChangeGroupArgs, rt: ChangeGroupRuntime, payload: unknown) {
  const url = args.url ?? rt.env.FACTORY_URL;
  const socketPath = ownerSocketPath(rt.cwd, args.stateDir);
  const info =
    args.stateDir !== undefined || url === undefined
      ? await lstat(socketPath).catch(() => undefined)
      : undefined;
  if (args.stateDir === undefined && !info) {
    const base = new URL(url ?? DEFAULT_RUN_URL);
    if (!["http:", "https:"].includes(base.protocol) || base.username || base.password)
      throw Error("Use an HTTP or HTTPS coordinator URL without credentials");
    const headers = new Headers({ accept: "application/json" });
    if (rt.env.FACTORY_TOKEN) headers.set("authorization", `Bearer ${rt.env.FACTORY_TOKEN}`);
    if (args.method === "POST") {
      headers.set("origin", base.origin);
      headers.set("content-type", "application/json");
    }
    const response = await (rt.fetch ?? fetch)(new URL(args.path, base), {
      method: args.method,
      headers,
      redirect: "error",
      ...(args.method === "POST" && { body: JSON.stringify(payload) }),
    });
    return {
      ok: response.ok,
      status: response.status,
      data: (await response.json().catch(() => undefined)) as unknown,
    };
  }
  if (!info?.isSocket() || info.uid !== process.getuid?.())
    throw Error(`No owned factory socket at ${socketPath}`);
  const sent = await send({
    socketPath,
    path: args.path,
    method: args.method,
    timeoutMs: OWNER_SOCKET_TIMEOUT_MS,
    headers: { ...OWNER_SOCKET_HEADERS, "content-type": "application/json" },
    ...(args.method === "POST" && { body: JSON.stringify(payload) }),
  });
  if (!sent.ok) throw Error(sent.error.message);
  const { status, body } = sent.value;
  return {
    ok: status >= 200 && status < 300,
    status,
    data: JSON.parse(new TextDecoder().decode(body)) as unknown,
  };
}

export async function changeGroupCommand(args: ChangeGroupArgs, rt: ChangeGroupRuntime) {
  try {
    const file: unknown = args.file
      ? JSON.parse(await readFile(resolve(rt.cwd, args.file), "utf8"))
      : undefined;
    const payload =
      file === undefined
        ? (args.body ?? {})
        : isRec(file) && Array.isArray(file.runs)
          ? file
          : { manifest: file };
    const { ok, status, data } = await request(args, rt, payload);
    if (!ok || !isRec(data) || data.ok !== true)
      throw Error(isRec(data) && typeof data.error === "string" ? data.error : `HTTP ${status}`);
    const value = data.value as ChangeGroup | ChangeGroup[];
    const output = args.json
      ? JSON.stringify(value, null, 2)
      : Array.isArray(value)
        ? value.map((g) => `${g.manifest.groupId}  ${g.state}`).join("\n") || "No change groups."
        : show(value);
    rt.out(output + "\n");
    return 0;
  } catch (e) {
    rt.err(`factory change-group: ${e instanceof Error ? e.message : "request failed"}\n`);
    return 1;
  }
}
