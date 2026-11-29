/**
 * The team policy wired into `factory up` (P2-48 for P2-47, ADR-0019 §2): a team's coordinator
 * serves `TEAM_API_ROUTES.teamPolicy` (version 0, then an admin's `PUT`); solo mode answers 404;
 * `factory team policy show` and `set` over the owner socket; and a replica following the
 * coordinator holds the policy in its copy and serves it. Also the live-session ring the server's
 * `runSession` reads (ADR-0020 §5).
 */
import { readFileSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { TEAM_API_ROUTES } from "@agentrail/contracts";
import { send } from "@agentrail/net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { parseArgs, TEAM_POLICY_USAGE_LINES, USAGE } from "../src/args.ts";
import { type ReplicaStarted, replicaServer, startReplica } from "../src/replica.ts";
import { OWNER_SOCKET_HEADERS, postOwner } from "../src/team-client.ts";
import { parseTeamPolicyArgs, TEAM_POLICY_USAGE, teamPolicyCommand } from "../src/team-policy.ts";
import { liveSessions } from "../src/up-wave4-sessions.ts";
import { type Checkout, checkout, OWNER, SLUG } from "./wave4/support.ts";

const sqliteOpen = (
  process.versions.bun
    ? await import("@agentrail/store/sqlite-bun")
    : await import("@agentrail/store/sqlite-node")
).open;
const serve = process.versions.bun
  ? (await import("@agentrail/server/serve-bun")).serveBun
  : (await import("@agentrail/server/serve-node")).serveNode;

const POLICY = JSON.parse(
  readFileSync(new URL("../../../examples/team-policy/team-policy.json", import.meta.url), "utf8"),
) as Record<string, unknown>;

const made: Checkout[] = [];
const replicas: ReplicaStarted[] = [];
afterEach(async () => {
  for (const r of replicas.splice(0)) await r.close();
  for (const c of made.splice(0)) await c.dispose();
});

async function onSocket(socketPath: string, method: "GET" | "PUT", body?: unknown, dryRun = false) {
  const r = await send({
    socketPath,
    method,
    path: `${TEAM_API_ROUTES.teamPolicy}${dryRun ? "?dryRun=true" : ""}`,
    headers: { ...OWNER_SOCKET_HEADERS, "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    timeoutMs: 30_000,
  });
  if (!r.ok) throw new Error(r.error.message);
  return { status: r.value.status, json: JSON.parse(new TextDecoder().decode(r.value.body)) };
}

/** A team's coordinator, initialised with the owner as its first admin. */
async function coordinator() {
  const c = await checkout({ short: true });
  made.push(c);
  const started = await c.start({ team: true });
  const socket = join(c.stateDir, "owner.sock");
  const init = await postOwner(socket, TEAM_API_ROUTES.users, {
    kind: "initialize",
    id: "tester.owner",
    github: { kind: "github", login: OWNER, id: 4242 },
  });
  expect(init).toMatchObject({ ok: true, value: { status: 202 } });
  return { c, started, socket };
}

describe("the team policy in factory up", () => {
  it("lists factory team policy in the help, as team-policy.ts spells it", () => {
    expect(TEAM_POLICY_USAGE).toContain("set <file> --expect <version>");
    expect(TEAM_POLICY_USAGE_LINES.join("\n")).toBe(TEAM_POLICY_USAGE);
    for (const line of TEAM_POLICY_USAGE_LINES) expect(USAGE).toContain(line);
  });

  it("a team's coordinator serves version 0, then an admin's PUT", async () => {
    const { socket } = await coordinator();
    expect(await onSocket(socket, "GET")).toEqual({ status: 200, json: { version: 0 } });
    const put = await onSocket(socket, "PUT", { expect: 0, policy: POLICY, reason: "first" });
    expect(put).toMatchObject({ status: 200, json: { version: 1, policy: POLICY } });
    expect(await onSocket(socket, "GET")).toMatchObject({ status: 200, json: { version: 1 } });
    // Against a version that is no longer the head: refused, with the current one.
    const stale = await onSocket(socket, "PUT", { expect: 0, policy: POLICY });
    expect(stale).toMatchObject({ status: 409, json: { code: "stale_policy" } });
  }, 90_000);

  it("previews configured repository workflows using the admission compiler", async () => {
    const { socket } = await coordinator();
    const preview = (spec: unknown) =>
      onSocket(
        socket,
        "PUT",
        {
          expect: 0,
          policy: { apiVersion: "factory/v1beta1", kind: "TeamPolicy", spec },
        },
        true,
      );
    expect(await preview({})).toMatchObject({
      status: 200,
      json: {
        dryRun: true,
        impacts: expect.arrayContaining([{ repo: SLUG, workflow: "acme.triage@1", status: "ok" }]),
      },
    });
    expect(
      await preview({ floors: { gates: [{ kind: "llm_judge", enforcement: "soft_mandatory" }] } }),
    ).toMatchObject({
      status: 200,
      json: {
        impacts: expect.arrayContaining([
          {
            repo: SLUG,
            workflow: "dev.issue-to-pr@1",
            status: "raised",
            raised: expect.arrayContaining([
              expect.stringMatching(/enforcement.*"advisory" → "soft_mandatory"/),
            ]),
          },
        ]),
      },
    });
    expect(await preview({ allow: { harnesses: ["codex"] } })).toMatchObject({
      status: 200,
      json: {
        impacts: expect.arrayContaining([
          {
            repo: SLUG,
            workflow: "acme.triage@1",
            status: "refused",
            reasons: expect.arrayContaining([
              expect.stringMatching(/team_policy_.*claude-code.*codex/),
            ]),
          },
        ]),
      },
    });
    expect(await onSocket(socket, "GET")).toEqual({ status: 200, json: { version: 0 } });
  }, 90_000);

  it("solo mode answers 404", async () => {
    const c = await checkout({});
    made.push(c);
    const started = await c.start();
    const r = await fetch(`${started.url}${TEAM_API_ROUTES.teamPolicy}`);
    expect(r.status).toBe(404);
  }, 60_000);

  it("factory team policy show and set, over the owner socket", async () => {
    const { c } = await coordinator();
    expect(parseArgs(["team", "policy", "show", "--state-dir", c.stateDir])).toEqual({
      command: "team-policy",
      args: { sub: "show", json: false, stateDir: c.stateDir },
    });
    const run = async (argv: string[]) => {
      const parsed = parseTeamPolicyArgs(argv);
      if (parsed === "help" || !parsed.ok) throw new Error(JSON.stringify(parsed));
      let out = "";
      let err = "";
      const code = await teamPolicyCommand(parsed.args, {
        cwd: c.checkout,
        out: (text) => {
          out += text;
        },
        err: (text) => {
          err += text;
        },
      });
      return { code, out, err };
    };
    expect(await run(["show", "--state-dir", c.stateDir])).toEqual({
      code: 0,
      out: "Team policy v0\nNo team policy has been set.\n",
      err: "",
    });
    const file = join(c.checkout, "policy.json");
    await writeFile(file, JSON.stringify(POLICY));
    expect(
      await run([
        "set",
        "policy.json",
        "--expect",
        "0",
        "--reason",
        "floors",
        "--state-dir",
        c.stateDir,
      ]),
    ).toEqual({ code: 0, out: "Team policy v1\n", err: "" });
    const shown = await run(["show", "--json", "--state-dir", c.stateDir]);
    expect(shown.code).toBe(0);
    expect(JSON.parse(shown.out)).toEqual(POLICY);
  }, 90_000);

  it("a replica holds the policy in its copy, and serves it", async () => {
    const { c, socket } = await coordinator();
    expect(await onSocket(socket, "PUT", { expect: 0, policy: POLICY })).toMatchObject({
      status: 200,
    });
    const replicaDir = join(c.dir, "replica");
    const started = await startReplica(
      {
        coordinator: { transport: "unix", socketPath: join(c.stateDir, "sync.sock") },
        stateDir: replicaDir,
        node: "laptop-replica",
        rebuild: false,
        port: 0,
      },
      {
        cwd: c.dir,
        out: () => {},
        err: () => {},
        stop: new Promise(() => {}),
        sqlite: sqliteOpen,
        serve: replicaServer({ serve, owner: { kind: "user", id: "tester.owner" }, port: 0 }),
        waitMs: 500,
        backoffMs: { first: 50, most: 500 },
      },
    );
    if (!started.ok) throw new Error(started.message);
    replicas.push(started.started);
    const replicaSocket = join(replicaDir, "owner.sock");
    const deadline = Date.now() + 30_000;
    let last: unknown;
    while (Date.now() < deadline) {
      last = await onSocket(replicaSocket, "GET").catch((error: unknown) => String(error));
      if ((last as { status?: number }).status === 200) break;
      await new Promise((r) => setTimeout(r, 100));
    }
    expect(last).toMatchObject({ status: 200, json: { version: 1, policy: POLICY } });
    expect(await onSocket(replicaSocket, "PUT", { expect: 1, policy: POLICY })).toMatchObject({
      status: 403,
      json: { code: "read_only_replica" },
    });

    // Model the log handing out a replacement engine after a rebuild.
    const current = started.started.log.core();
    const reads: string[] = [];
    const replacement = {
      ...current,
      projections: async (stream: string) => {
        reads.push(stream);
        if (stream === "team_policy")
          return {
            teamPolicy: {
              version: 2,
              policy: { apiVersion: "factory/v1beta1", kind: "TeamPolicy", spec: {} },
            },
          };
        return current.projections(stream);
      },
    };
    const core = vi.spyOn(started.started.log, "core").mockReturnValue(replacement);
    try {
      expect(await onSocket(replicaSocket, "GET")).toMatchObject({
        status: 200,
        json: { version: 2 },
      });
      expect(reads).toContain("directory");
      expect(reads).toContain("team_policy");
    } finally {
      core.mockRestore();
    }
  }, 90_000);
});

describe("the live-session ring", () => {
  const lease = { runId: "r_1", stage: { id: "implement", attempt: 1 }, leaseId: "l_1" };
  const read = async (stream: ReadableStream<unknown>) => {
    const out: unknown[] = [];
    for await (const value of stream) out.push(value);
    return out;
  };

  it("streams a run's live lease: its tail, then live events, until the lease ends", async () => {
    const sessions = liveSessions(() => 0);
    expect(sessions.activeLease("r_1")).toBeUndefined();
    // No live lease: the stream ends at once.
    expect(sessions.session("r_1", new AbortController().signal)).toBeUndefined();
    sessions.ring.open(lease);
    sessions.ring.append(lease, [{ type: "text", text: "one" } as never]);
    expect(sessions.activeLease("r_1")).toBe("l_1");
    const active = sessions.session("r_1", new AbortController().signal);
    if (!active) throw Error("missing live lease");
    const stream = read(active);
    sessions.ring.append(lease, [{ type: "text", text: "two" } as never]);
    sessions.ring.end("l_1");
    expect((await stream).map((e) => (e as { seq: number }).seq)).toEqual([1, 2]);
    expect(sessions.activeLease("r_1")).toBeUndefined();
  });

  it("is the one factory up serves", async () => {
    const c = await checkout({});
    made.push(c);
    const started = await c.start();
    expect(started.agents?.server.wave4?.session).toBe(started.agents?.sessions.session);
    expect(started.agents?.server.wave4?.policy).toBeDefined();
  }, 60_000);
});
