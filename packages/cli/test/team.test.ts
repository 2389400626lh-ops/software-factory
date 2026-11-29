/**
 * `factory team` (P2-20b): its arguments, the `DirectoryCommand`s it sends to
 * `TEAM_API_ROUTES.users` over the owner socket, and its messages for every answer: accepted,
 * solo mode, a stopped `factory up`, access refusals and directory refusals.
 */
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { TEAM_API_ROUTES } from "@agentrail/contracts";
import { afterEach, describe, expect, it } from "vitest";
import { parseArgs, USAGE } from "../src/args.ts";
import { runAsync } from "../src/main.ts";
import { parseTeamArgs, TEAM_USAGE, TEAM_USAGE_LINE } from "../src/team-args.ts";
import { OWNER_SOCKET_HEADERS, ownerSocketPath } from "../src/team-client.ts";
import {
  type Answer,
  cleanup,
  type FakeOwner,
  fakeOwner,
  staleSocket,
  stateDir,
} from "./owner-socket.ts";

const dirs: string[] = [];
const owners: FakeOwner[] = [];
afterEach(async () => {
  for (const o of owners.splice(0)) await o.close();
  cleanup(dirs);
});

async function serve(answer: Answer | ((body: unknown) => Answer)) {
  const owner = await fakeOwner((seen) =>
    typeof answer === "function" ? answer(seen.body) : answer,
  );
  owners.push(owner);
  dirs.push(owner.stateDir);
  return owner;
}

const team = (dir: string, ...argv: string[]) =>
  runAsync(["team", ...argv, "--state-dir", dir], { cwd: dir, ownerTimeoutMs: 2_000 });

const parsed = (...argv: string[]) => {
  const p = parseTeamArgs(argv);
  if (p === "help" || !p.ok) throw new Error(`expected a command: ${JSON.stringify(p)}`);
  return p.args.command;
};
const refusal = (...argv: string[]) => {
  const p = parseTeamArgs(argv);
  if (p === "help" || p.ok) throw new Error(`expected a refusal: ${JSON.stringify(p)}`);
  return p.message;
};

const SLACK = "T0ACME42/U0PRIYA7";
const ORG = "0f8b2e6a-1c2d-4e5f-8a9b-0c1d2e3f4a5b";
const LINEAR_USER = "1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d";

describe("factory team arguments", () => {
  it("init builds the directory's initialize command, the owner bound by GitHub id", () => {
    expect(
      parsed("init", "--id", "alice.chen", "--github", "alice:583231", "--name", "Alice Chen"),
    ).toEqual({
      kind: "initialize",
      id: "alice.chen",
      github: { kind: "github", login: "alice", id: 583231 },
      displayName: "Alice Chen",
    });
    expect(parsed("init", "--id=alice.chen", "--github=alice:1")).toEqual({
      kind: "initialize",
      id: "alice.chen",
      github: { kind: "github", login: "alice", id: 1 },
    });
  });

  it("init needs a directory id and a GitHub identity with its numeric id", () => {
    expect(refusal("init", "--github", "alice:1")).toMatch(/needs a directory user id/);
    expect(refusal("init", "--id", "alice", "--github", "alice:1")).toMatch(
      /"alice" is not a directory user id.*at least one '\.' or '_'/,
    );
    expect(refusal("init", "--id", "alice.chen")).toMatch(/needs --github <login>:<numeric id>/);
    expect(refusal("init", "--id", "alice.chen", "--github", "alice")).toMatch(
      /add your numeric GitHub id \(alice:<id>\)/,
    );
    expect(refusal("init", "--id", "alice.chen", "--github", "alice:abc")).toMatch(
      /numeric user id/,
    );
    expect(refusal("init", "--id", "alice.chen", "--github", "al_ice:1")).toMatch(
      /--github needs login/,
    );
  });

  it("add takes roles (repeated or comma-separated) and identities of every kind", () => {
    expect(
      parsed(
        "add",
        "priya.nair",
        "--role",
        "approver,requester",
        "--role",
        "approver",
        "--name",
        "Priya Nair",
        "--github",
        "priya:42",
        "--tailnet",
        "priya@example.com:67890",
        "--slack",
        SLACK,
        "--linear",
        `${ORG}/${LINEAR_USER}`,
      ),
    ).toEqual({
      kind: "add_user",
      user: {
        id: "priya.nair",
        roles: ["approver", "requester"],
        displayName: "Priya Nair",
        identities: [
          { kind: "github", login: "priya", id: 42 },
          { kind: "tailnet", login: "priya@example.com", id: "67890" },
          { kind: "slack", team: "T0ACME42", user: "U0PRIYA7" },
          { kind: "linear", organization: ORG, user: LINEAR_USER },
        ],
      },
    });
    expect(parsed("add", "dev_bot", "--role", "viewer")).toEqual({
      kind: "add_user",
      user: { id: "dev_bot", roles: ["viewer"] },
    });
    expect(parsed("add", "dev.k", "--role", "viewer", "--tailnet", "dev@github")).toEqual({
      kind: "add_user",
      user: {
        id: "dev.k",
        roles: ["viewer"],
        identities: [{ kind: "tailnet", login: "dev@github" }],
      },
    });
  });

  it("add refuses a missing or unknown role and malformed identities", () => {
    expect(refusal("add", "priya.nair")).toMatch(/needs --role/);
    expect(refusal("add", "priya.nair", "--role", "owner")).toMatch(/unknown role "owner"/);
    expect(refusal("add", "priya.nair", "--role", "viewer", "--slack", "acme/priya")).toMatch(
      /--slack needs <team id>\/<user id>/,
    );
    expect(refusal("add", "priya.nair", "--role", "viewer", "--linear", "a/b")).toMatch(
      /--linear needs/,
    );
    expect(refusal("add", "priya.nair", "--role", "viewer", "extra")).toMatch(
      /unexpected argument: extra/,
    );
    expect(refusal("add", "priya.nair", "--role", "viewer", "--reason", "x")).toMatch(
      /unknown option: --reason/,
    );
  });

  it("role replaces the roles; bind and unbind take exactly one identity", () => {
    expect(parsed("role", "priya.nair", "maintainer", "approver,viewer")).toEqual({
      kind: "set_roles",
      id: "priya.nair",
      roles: ["maintainer", "approver", "viewer"],
    });
    expect(refusal("role", "priya.nair")).toMatch(/needs the user's roles/);
    expect(parsed("bind", "priya.nair", "--slack", SLACK)).toEqual({
      kind: "bind_identity",
      id: "priya.nair",
      identity: { kind: "slack", team: "T0ACME42", user: "U0PRIYA7" },
    });
    expect(parsed("unbind", "priya.nair", "--github", "priya")).toEqual({
      kind: "unbind_identity",
      id: "priya.nair",
      identity: { kind: "github", login: "priya" },
    });
    expect(refusal("bind", "priya.nair")).toMatch(/exactly one identity/);
    expect(refusal("bind", "priya.nair", "--slack", SLACK, "--github", "priya:1")).toMatch(
      /exactly one identity/,
    );
  });

  it("deactivate needs a reason", () => {
    expect(parsed("deactivate", "priya.nair", "--reason", "left the team")).toEqual({
      kind: "deactivate_user",
      id: "priya.nair",
      reason: "left the team",
    });
    expect(refusal("deactivate", "priya.nair")).toMatch(/needs --reason/);
  });

  it("group puts the whole group, or removes it", () => {
    expect(
      parsed(
        "group",
        "acme/web",
        "--name",
        "Web",
        "--member",
        "priya.nair,dev.k",
        "--member",
        "alice.chen",
        "--repo",
        "acme/web",
        "--repo",
        "acme/web-*",
        "--daily-usd",
        "25",
        "--monthly-usd",
        "400.5",
      ),
    ).toEqual({
      kind: "put_group",
      group: {
        id: "acme/web",
        displayName: "Web",
        members: ["priya.nair", "dev.k", "alice.chen"],
        repos: ["acme/web", "acme/web-*"],
        budgets: { daily: { maxCostUsd: 25 }, monthly: { maxCostUsd: 400.5 } },
      },
    });
    expect(parsed("group", "platform")).toEqual({
      kind: "put_group",
      group: { id: "platform", members: [] },
    });
    expect(parsed("group", "platform", "--remove")).toEqual({
      kind: "remove_group",
      id: "platform",
    });
    expect(refusal("group", "platform", "--remove", "--member", "dev.k")).toMatch(
      /takes no other options/,
    );
    expect(refusal("group", "Platform")).toMatch(/is not a group id/);
    expect(refusal("group", "platform", "--member", "dev")).toMatch(/not a directory user id/);
    expect(refusal("group", "platform", "--repo", "web")).toMatch(/--repo needs owner\/name/);
    expect(refusal("group", "platform", "--daily-usd", "-1")).toMatch(
      /--daily-usd needs a dollar amount/,
    );
  });

  it("names the subcommands it knows, and shows help", () => {
    expect(refusal()).toMatch(
      /team needs a subcommand: init, add, update, role, bind, unbind, deactivate, reactivate, default-role, group/,
    );
    expect(refusal("promote")).toMatch(/unknown team subcommand: promote/);
    expect(parseTeamArgs(["--help"])).toBe("help");
    expect(parseTeamArgs(["add", "--help"])).toBe("help");
    expect(parseArgs(["team", "bind", "-h"])).toEqual({ command: "help" });
    expect(parseArgs(["team"])).toMatchObject({ command: "error" });
    expect(USAGE).toContain(TEAM_USAGE_LINE);
    expect(USAGE).toContain(TEAM_USAGE);
    expect(TEAM_USAGE).toContain("factory team init --id <your.id> --github <login>:<numeric id>");
    expect(TEAM_USAGE).toMatch(/team exit codes: 0 .*1 .*\n2 usage/s);
  });

  it("finds the owner socket in the state directory factory up uses", () => {
    expect(ownerSocketPath("/work/repo", "/srv/factory")).toBe("/srv/factory/owner.sock");
    expect(ownerSocketPath("/work/repo", "state")).toBe("/work/repo/state/owner.sock");
  });
});

describe("factory team over the owner socket", () => {
  it("init POSTs the initialize command to the users route, as JSON, with the owner-socket headers", async () => {
    const owner = await serve({ status: 202, body: { ok: true } });
    const out = await team(
      owner.stateDir,
      "init",
      "--id",
      "alice.chen",
      "--github",
      "alice:583231",
    );
    expect(out).toMatchObject({ code: 0, stderr: "" });
    expect(out.stdout).toContain(
      "Team mode is on: the directory has alice.chen as its first admin",
    );
    expect(out.stdout).toContain("factory login");
    expect(owner.seen).toHaveLength(1);
    const [seen] = owner.seen;
    expect(seen?.method).toBe("POST");
    expect(seen?.path).toBe(TEAM_API_ROUTES.users);
    expect(seen?.headers).toMatchObject({
      ...OWNER_SOCKET_HEADERS,
      "content-type": "application/json",
    });
    expect(seen?.body).toEqual({
      kind: "initialize",
      id: "alice.chen",
      github: { kind: "github", login: "alice", id: 583231 },
    });
  });

  it("prints what each accepted change did", async () => {
    const owner = await serve({ status: 202 });
    const cases: [string[], string][] = [
      [
        ["add", "priya.nair", "--role", "approver", "--slack", SLACK],
        "Added priya.nair (approver) with 1 identity.\n",
      ],
      [["role", "priya.nair", "maintainer"], "priya.nair's roles are now: maintainer.\n"],
      [["bind", "priya.nair", "--github", "priya:42"], "Bound GitHub priya (42) to priya.nair.\n"],
      [
        ["unbind", "priya.nair", "--slack", SLACK],
        "Unbound Slack T0ACME42/U0PRIYA7 from priya.nair.\n",
      ],
      [["deactivate", "priya.nair", "--reason", "left"], "Deactivated priya.nair.\n"],
      [
        ["group", "web", "--member", "priya.nair", "--repo", "acme/web"],
        "Group web now has 1 member and owns acme/web.\n",
      ],
      [["group", "web", "--remove"], "Removed group web.\n"],
    ];
    for (const [argv, stdout] of cases)
      expect(await team(owner.stateDir, ...argv)).toEqual({ code: 0, stdout, stderr: "" });
    expect(owner.seen.map((s) => (s.body as { kind: string }).kind)).toEqual([
      "add_user",
      "set_roles",
      "bind_identity",
      "unbind_identity",
      "deactivate_user",
      "put_group",
      "remove_group",
    ]);
  });

  it("says solo mode on a 404, and how to start a team", async () => {
    const owner = await serve({ status: 404, body: { ok: false, error: "not found" } });
    const out = await team(owner.stateDir, "add", "priya.nair", "--role", "viewer");
    expect(out.code).toBe(1);
    expect(out.stdout).toBe("");
    expect(out.stderr).toBe(
      "factory team add: This factory is in solo mode: it has no team directory yet. On the coordinator host, as its owner, run `factory team init --id <your.id> --github <login>:<numeric id>` first.\n",
    );
    const init = await team(owner.stateDir, "init", "--id", "alice.chen", "--github", "alice:1");
    expect(init.code).toBe(1);
    expect(init.stderr).toMatch(/doesn't serve the team directory/);
  });

  it("explains each directory refusal (409)", async () => {
    const expected: Record<string, RegExp> = {
      duplicate:
        /that id is taken, or an identity is already bound.*the team directory already exists/,
      unknown_user: /has no user with that id/,
      last_admin: /no active admin/,
      unknown_member: /names a user the directory doesn't have/,
      unstable_identity: /must be bound by stable ids.*--github login:12345/,
    };
    for (const [code, message] of Object.entries(expected)) {
      const owner = await serve({
        status: 409,
        body: { ok: false, error: `refused: ${code}`, code },
      });
      const out = await team(owner.stateDir, "role", "priya.nair", "admin");
      expect(out.code).toBe(1);
      expect(out.stderr).toMatch(message);
      expect(out.stderr).toContain(`(factory up said: refused: ${code})`);
    }
  });

  it("explains each access refusal (401, 403, 503)", async () => {
    const cases: [number, Record<string, unknown>, RegExp][] = [
      [
        401,
        { code: "unauthenticated" },
        /didn't accept the owner socket as proof.*refused to add priya\.nair/,
      ],
      [
        403,
        { code: "role_required", needs: ["admin"] },
        /You may not add priya\.nair: it needs the admin role/,
      ],
      [
        403,
        { code: "read_only_replica", coordinator: { node: "mini", url: "http://mini.tail:4100" } },
        /read-only replica, so it can't add priya\.nair\. Run the command on the coordinator, mini \(http:\/\/mini\.tail:4100\)/,
      ],
      [
        503,
        { code: "replica_syncing", coordinator: { node: "mini" } },
        /still copying.*use the coordinator, mini\./,
      ],
      [403, { code: "not_a_person" }, /the caller is a node, not a person/],
      [403, {}, /refused to add priya\.nair \(403\)\. \(factory up said: origin not allowed/],
    ];
    for (const [status, extra, message] of cases) {
      const owner = await serve({
        status,
        body: { ok: false, error: extra.code ? "refused" : "origin not allowed: (none)", ...extra },
      });
      const out = await team(owner.stateDir, "add", "priya.nair", "--role", "viewer");
      expect(out.code).toBe(1);
      expect(out.stderr).toMatch(message);
    }
  });

  it("reports other statuses with the server's own words, trimmed", async () => {
    const owner = await serve({ status: 500, body: { ok: false, error: "x".repeat(2000) } });
    const out = await team(owner.stateDir, "deactivate", "priya.nair", "--reason", "left");
    expect(out.code).toBe(1);
    expect(out.stderr).toMatch(/couldn't deactivate priya\.nair: it answered 500/);
    expect(out.stderr.length).toBeLessThan(700);
  });

  it("says factory up isn't running when there is no socket", async () => {
    const dir = stateDir();
    dirs.push(dir);
    const out = await team(dir, "role", "priya.nair", "viewer");
    expect(out.code).toBe(1);
    expect(out.stderr).toBe(
      `factory team role: factory up isn't running here: there is no owner socket at ${join(dir, "owner.sock")}. Start \`factory up\` (with --state-dir if it keeps its state elsewhere), or pass the --state-dir it uses.\n`,
    );
  });

  it("says factory up stopped when the socket is left over and nothing listens", async () => {
    const dir = await staleSocket();
    dirs.push(dir);
    const out = await team(dir, "role", "priya.nair", "viewer");
    expect(out.code).toBe(1);
    expect(out.stderr).toMatch(
      /factory up isn't running here: nothing answers on .*owner\.sock \(the socket is left over/,
    );
  });

  it("refuses a file that isn't a socket", async () => {
    const dir = stateDir();
    dirs.push(dir);
    writeFileSync(join(dir, "owner.sock"), "");
    const out = await team(dir, "role", "priya.nair", "viewer");
    expect(out.code).toBe(1);
    expect(out.stderr).toMatch(/is not a socket/);
  });

  it("gives up when factory up doesn't answer", async () => {
    const owner = await serve("hang");
    const out = await runAsync(
      ["team", "role", "priya.nair", "viewer", "--state-dir", owner.stateDir],
      {
        cwd: owner.stateDir,
        ownerTimeoutMs: 200,
      },
    );
    expect(out.code).toBe(1);
    expect(out.stderr).toMatch(/didn't answer on .*owner\.sock within 200 ms/);
  });

  it("exits 2 on a bad command line, sending nothing", async () => {
    const owner = await serve({ status: 202 });
    const out = await team(owner.stateDir, "role", "priya.nair", "owner");
    expect(out.code).toBe(2);
    expect(out.stderr).toMatch(/^factory: unknown role "owner"/);
    expect(owner.seen).toHaveLength(0);
  });
});

it("sends profile updates, reactivation and default viewer changes through factory team", async () => {
  const owner = await serve({ status: 202, body: { ok: true } });
  for (const argv of [
    ["update", "alice.chen", "--name", "Alice Chen"],
    ["reactivate", "alice.chen"],
    ["default-role", "viewer"],
    ["default-role", "none"],
  ]) {
    expect((await team(owner.stateDir, ...argv)).code).toBe(0);
  }
  expect(parsed("update", "alice.chen", "--name", "Alice Chen")).toEqual({
    kind: "update_user",
    id: "alice.chen",
    displayName: "Alice Chen",
  });
  expect(parsed("reactivate", "alice.chen")).toEqual({ kind: "reactivate_user", id: "alice.chen" });
  expect(parsed("default-role", "viewer")).toEqual({ kind: "set_default_role", role: "viewer" });
  expect(parsed("default-role", "none")).toEqual({ kind: "set_default_role", role: null });
  expect(refusal("default-role", "admin")).toMatch(/viewer/);
});
