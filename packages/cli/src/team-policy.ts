import { lstat, readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { TEAM_API_ROUTES, type TeamPolicyResponse, validate } from "@agentrail/contracts";
import { send } from "@agentrail/net";
import { parse } from "yaml";
import type { TeamRuntime } from "./team.ts";
import {
  describeAccessError,
  describeOtherStatus,
  OWNER_SOCKET_HEADERS,
  OWNER_SOCKET_TIMEOUT_MS,
  ownerSocketPath,
} from "./team-client.ts";

export const TEAM_POLICY_USAGE =
  "factory team policy show [--json] [--state-dir <dir>]\nfactory team policy set <file> --expect <version> [--reason <text>] [--state-dir <dir>]";
export type TeamPolicyArgs = (
  | { sub: "show"; json: boolean }
  | { sub: "set"; file: string; expect: number; reason?: string }
) & {
  stateDir?: string;
};
export function parseTeamPolicyArgs(
  argv: readonly string[],
): { ok: true; args: TeamPolicyArgs } | { ok: false; message: string } | "help" {
  if (argv.includes("--help") || argv.includes("-h")) return "help";
  const [mode, ...rest] = argv;
  try {
    const { positionals, values } = parseArgs({
      args: rest,
      allowPositionals: true,
      options: {
        "state-dir": { type: "string" },
        json: { type: "boolean" },
        expect: { type: "string" },
        reason: { type: "string" },
      },
    });
    const common = values["state-dir"] !== undefined ? { stateDir: values["state-dir"] } : {};
    if (
      mode === "show" &&
      !positionals.length &&
      values.reason === undefined &&
      values.expect === undefined
    )
      return { ok: true, args: { ...common, sub: "show", json: values.json ?? false } };
    if (mode === "set" && positionals.length === 1 && positionals[0] && !values.json) {
      if (
        values.expect === undefined ||
        !/^\d+$/.test(values.expect) ||
        !Number.isSafeInteger(Number(values.expect))
      )
        return { ok: false, message: "--expect requires a nonnegative integer version" };
      return {
        ok: true,
        args: {
          ...common,
          sub: "set",
          file: positionals[0],
          expect: Number(values.expect),
          ...(values.reason === undefined ? {} : { reason: values.reason }),
        },
      };
    }
  } catch (e) {
    return { ok: false, message: e instanceof Error ? e.message : TEAM_POLICY_USAGE };
  }
  return { ok: false, message: TEAM_POLICY_USAGE };
}

async function request(
  socketPath: string,
  method: "GET" | "PUT",
  timeoutMs: number,
  body?: unknown,
): Promise<TeamPolicyResponse> {
  const stat = await lstat(socketPath).catch(() => undefined);
  if (!stat?.isSocket() || stat.uid !== process.getuid?.())
    throw Error(`no owned factory socket at ${socketPath}`);
  const r = await send({
    socketPath,
    path: TEAM_API_ROUTES.teamPolicy,
    method,
    headers: { ...OWNER_SOCKET_HEADERS, "content-type": "application/json" },
    timeoutMs,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  if (!r.ok) throw Error(r.error.message);
  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder().decode(r.value.body));
  } catch {
    throw Error(`factory returned HTTP ${r.value.status} with an unreadable response`);
  }
  const data = (
    parsed && typeof parsed === "object" ? parsed : {}
  ) as Partial<TeamPolicyResponse> & {
    code?: string;
    current?: Partial<TeamPolicyResponse>;
    problems?: { pointer: string; message: string }[];
  };
  if (r.value.status !== 200) {
    if (r.value.status === 404)
      throw Error("This factory has no team policy. Initialize team mode first.");
    if (data?.code === "stale_policy")
      throw Error(
        `The policy changed to version ${data.current?.version}. Read it again before setting it.`,
      );
    if (data?.code === "invalid_policy" && Array.isArray(data.problems))
      throw Error(
        data.problems
          .map((p: { pointer: string; message: string }) => `${p.pointer || "/"} ${p.message}`)
          .join("\n"),
      );
    throw Error(
      describeAccessError(data, "access team policy") ??
        describeOtherStatus(r.value.status, data, "access team policy"),
    );
  }
  if (
    typeof data.version !== "number" ||
    !Number.isSafeInteger(data.version) ||
    data.version < 0 ||
    (data.version > 0 && !validate("TeamPolicy", data.policy).ok)
  )
    throw Error("factory returned an invalid policy response");
  return { version: data.version, ...(data.policy && { policy: data.policy }) };
}
export async function teamPolicyCommand(args: TeamPolicyArgs, rt: TeamRuntime): Promise<number> {
  try {
    const socket = ownerSocketPath(rt.cwd, args.stateDir);
    const timeout = rt.timeoutMs ?? OWNER_SOCKET_TIMEOUT_MS;
    if (args.sub === "show") {
      const head = await request(socket, "GET", timeout);
      if (args.json)
        rt.out(
          `${JSON.stringify(head.policy ?? { apiVersion: "factory/v1beta1", kind: "TeamPolicy", spec: {} }, null, 2)}\n`,
        );
      else
        rt.out(
          head.policy
            ? `Team policy v${head.version}\n${JSON.stringify(head.policy, null, 2)}\n`
            : "Team policy v0\nNo team policy has been set.\n",
        );
    } else {
      const policy: unknown = parse(await readFile(resolve(rt.cwd, args.file), "utf8"), {
        prettyErrors: false,
      });
      const result = await request(socket, "PUT", timeout, {
        expect: args.expect,
        policy,
        ...(args.reason === undefined ? {} : { reason: args.reason }),
      });
      rt.out(`Team policy v${result.version}\n`);
    }
    return 0;
  } catch (e) {
    rt.err(`factory team policy: ${e instanceof Error ? e.message : "request failed"}\n`);
    return 1;
  }
}
