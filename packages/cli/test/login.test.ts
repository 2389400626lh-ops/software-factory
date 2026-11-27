/**
 * `factory login` (P2-20b): it POSTs `TEAM_API_ROUTES.loginCode` on the owner socket and prints the
 * link with its expiry. The code appears once, inside the link on stdout, and nowhere else.
 */
import { TEAM_API_ROUTES } from "@agentrail/contracts";
import { afterEach, describe, expect, it } from "vitest";
import { parseArgs, USAGE } from "../src/args.ts";
import { LOGIN_USAGE, LOGIN_USAGE_LINE, parseLoginArgs } from "../src/login-args.ts";
import { runAsync } from "../src/main.ts";
import { OWNER_SOCKET_HEADERS } from "../src/team-client.ts";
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

async function serve(answer: Answer) {
  const owner = await fakeOwner(() => answer);
  owners.push(owner);
  dirs.push(owner.stateDir);
  return owner;
}

const NOW = Date.parse("2026-11-27T10:00:00Z");
const CODE = "test-code-3q2+7w-5f1a9c0d2b4e6f8a1c3e5d7b9f0a2c4e";
const URL_WITH_CODE = `http://127.0.0.1:4100/login?code=${encodeURIComponent(CODE)}`;
const login = (dir: string, ...argv: string[]) =>
  runAsync(["login", "--state-dir", dir, ...argv], {
    cwd: dir,
    now: () => NOW,
    ownerTimeoutMs: 2_000,
  });

const occurrences = (text: string, needle: string) => text.split(needle).length - 1;

describe("factory login arguments", () => {
  it("takes only --state-dir, and shows help", () => {
    expect(parseLoginArgs([])).toEqual({ ok: true, args: { stateDir: undefined } });
    expect(parseLoginArgs(["--state-dir=/srv/f"])).toEqual({
      ok: true,
      args: { stateDir: "/srv/f" },
    });
    expect(parseLoginArgs(["--state-dir"])).toEqual({
      ok: false,
      message: "--state-dir needs a directory",
    });
    expect(parseLoginArgs(["--open"])).toEqual({ ok: false, message: "unknown option: --open" });
    expect(parseLoginArgs(["now"])).toEqual({ ok: false, message: "unexpected argument: now" });
    expect(parseLoginArgs(["--help"])).toBe("help");
    expect(parseArgs(["login", "-h"])).toEqual({ command: "help" });
    expect(USAGE).toContain(LOGIN_USAGE_LINE);
    expect(USAGE).toContain(LOGIN_USAGE);
  });
});

describe("factory login over the owner socket", () => {
  it("POSTs the loginCode route and prints the link and when it expires", async () => {
    const owner = await serve({
      status: 200,
      body: { code: CODE, url: URL_WITH_CODE, expiresAt: "2026-11-27T10:02:00Z" },
    });
    const out = await login(owner.stateDir);
    expect(out).toEqual({
      code: 0,
      stdout: `Open this link in your browser to sign in as the owner. It works once, until 2026-11-27T10:02:00Z (in 120 s).\n\n  ${URL_WITH_CODE}\n\nDon't share it: whoever opens it first is signed in as you.\n`,
      stderr: "",
    });
    expect(owner.seen).toHaveLength(1);
    expect(owner.seen[0]).toMatchObject({
      method: "POST",
      path: TEAM_API_ROUTES.loginCode,
      headers: OWNER_SOCKET_HEADERS,
    });
  });

  it("prints the code only inside the link, once", async () => {
    const owner = await serve({
      status: 200,
      body: {
        code: "plaincodetest0123456789",
        url: "http://127.0.0.1:4100/login?code=plaincodetest0123456789",
        expiresAt: "2026-11-27T10:02:00Z",
      },
    });
    const out = await login(owner.stateDir);
    expect(occurrences(out.stdout, "plaincodetest0123456789")).toBe(1);
    expect(out.stderr).toBe("");
  });

  it("says when the link has already expired by this machine's clock", async () => {
    const owner = await serve({
      status: 200,
      body: { code: CODE, url: URL_WITH_CODE, expiresAt: "2026-11-27T09:59:00Z" },
    });
    const out = await login(owner.stateDir);
    expect(out.code).toBe(0);
    expect(out.stdout).toMatch(/It expired at 2026-11-27T09:59:00Z by this machine's clock/);
  });

  it("refuses an answer it can't trust, without echoing it", async () => {
    const bad = [
      {
        code: "secretcodetest1",
        url: "javascript:alert(1)//secretcodetest1",
        expiresAt: "2026-11-27T10:02:00Z",
      },
      {
        code: "secretcodetest1",
        url: "http://127.0.0.1:4100/login?code=secretcodetest1\u001b[2J",
        expiresAt: "2026-11-27T10:02:00Z",
      },
      {
        code: "secretcodetest1",
        url: "http://127.0.0.1:4100/login?code=secretcodetest1",
        expiresAt: "soon",
      },
      { code: "secretcodetest1", expiresAt: "2026-11-27T10:02:00Z" },
      "secretcodetest1",
    ];
    for (const body of bad) {
      const owner = await serve({ status: 200, body });
      const out = await login(owner.stateDir);
      expect(out.code).toBe(1);
      expect(out.stdout).toBe("");
      expect(out.stderr).toMatch(/isn't a login link this CLI can read/);
      expect(out.stderr).not.toContain("secretcodetest1");
    }
  });

  it("explains a refusal on the owner socket", async () => {
    const owner = await serve({
      status: 403,
      body: { ok: false, error: "not the owner socket", code: "unauthenticated" },
    });
    const out = await login(owner.stateDir);
    expect(out.code).toBe(1);
    expect(out.stderr).toMatch(
      /^factory login: factory up didn't accept the owner socket as proof of who you are, so it refused to open a login link\./,
    );
  });

  it("never repeats a refusal's or an error's own text, which could carry login material", async () => {
    // Synthetic login material, where a mismatched or failing server could put it.
    const LEAK = "test-code-leak-9f8e7d6c5b4a";
    const link = `http://127.0.0.1:4100/login?code=${LEAK}`;
    const answers: { status: number; body: unknown; says: RegExp }[] = [
      {
        status: 400,
        body: { ok: false, error: `bad request for ${link}` },
        says: /^factory login: factory up rejected the request to open a login link as malformed\.\n$/,
      },
      {
        status: 403,
        body: { ok: false, error: `not the owner: ${link}`, code: "unauthenticated" },
        says: /^factory login: factory up didn't accept the owner socket as proof of who you are, so it refused to open a login link\.\n$/,
      },
      {
        status: 403,
        body: { ok: false, error: link, code: "role_required", needs: ["admin", LEAK] },
        says: /^factory login: You may not open a login link: it needs the admin role, and the owner socket's user doesn't hold it\.\n$/,
      },
      {
        status: 403,
        body: { ok: false, error: link, code: "not_a_person" },
        says: /^factory login: factory up refused to open a login link: the caller is a node, not a person\.\n$/,
      },
      {
        // A code this CLI doesn't know is not printed either.
        status: 403,
        body: { ok: false, error: link, code: LEAK },
        says: /^factory login: factory up refused to open a login link \(403\)\.\n$/,
      },
      {
        status: 403,
        body: {
          ok: false,
          error: link,
          code: "read_only_replica",
          coordinator: { node: LEAK, url: link },
        },
        says: /^factory login: This factory is a read-only replica, so it can't open a login link\. Run the command on the coordinator\.\n$/,
      },
      {
        status: 503,
        body: { ok: false, error: link, code: "replica_syncing", coordinator: { node: LEAK } },
        says: /^factory login: This replica is still copying the coordinator's history and can't open a login link yet\. Try again shortly, or use the coordinator\.\n$/,
      },
      {
        status: 500,
        body: { ok: false, error: `crashed while minting ${link}`, code: LEAK, url: link },
        says: /^factory login: factory up couldn't open a login link: it answered 500\.\n$/,
      },
      { status: 500, body: link, says: /it answered 500\.\n$/ },
    ];
    for (const { status, body, says } of answers) {
      const owner = await serve({ status, body });
      const out = await login(owner.stateDir);
      expect(out.code).toBe(1);
      expect(out.stdout).toBe("");
      expect(out.stderr).toMatch(says);
      expect(out.stderr).not.toContain(LEAK);
      expect(out.stderr).not.toContain("code=");
    }
  });

  it("says solo mode needs no login on a 404", async () => {
    const owner = await serve({ status: 404, body: { ok: false, error: "not found" } });
    const out = await login(owner.stateDir);
    expect(out.code).toBe(1);
    expect(out.stderr).toMatch(/solo mode, where the web UI needs no login/);
  });

  it("says factory up isn't running, with no socket or a stale one", async () => {
    const empty = stateDir();
    dirs.push(empty);
    const none = await login(empty);
    expect(none.code).toBe(1);
    expect(none.stderr).toMatch(
      /^factory login: factory up isn't running here: there is no owner socket/,
    );
    const stale = await staleSocket();
    dirs.push(stale);
    const left = await login(stale);
    expect(left.code).toBe(1);
    expect(left.stderr).toMatch(
      /^factory login: factory up isn't running here: nothing answers on/,
    );
  });
});
